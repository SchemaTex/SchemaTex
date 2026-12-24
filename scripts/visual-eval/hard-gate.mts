/** Layer-1 Deterministic Eval Hard Gate (fast, zero-AI, CI-ready).
 *
 * Runs real user cases (or filtered corpus) against the working-tree engine and
 * enforces structural invariants that must NEVER regress:
 *   - No thrown exceptions / ENGINE_BUG crashes
 *   - Valid SVG with finite, positive viewBox and zero NaN/Infinity coordinates
 *   - Zero executable XSS payloads (<script>, on*= handlers, javascript: hrefs)
 *   - Output honesty: a case with broken SVG or error diagnostics may never claim `valid`
 *   - Render compute budget: every case completes within `--budget-ms` (default 2000ms)
 *
 * Usage:
 *   node_modules/.bin/vite-node scripts/visual-eval/hard-gate.mts --real-only
 *   node_modules/.bin/vite-node scripts/visual-eval/hard-gate.mts --type circuit --split all
 *   node_modules/.bin/vite-node scripts/visual-eval/hard-gate.mts --split all --budget-ms 2000 --strict
 */
import { writeFile, mkdir } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import { loadGoals, sourceOf, renderCase, outDir, engineStamp, type Goal } from "./lib.mts";
import { checkSvgIntegrity, isRealUserCase, type SvgViolation } from "./svg-integrity.ts";

interface GateCaseResult {
  id: string;
  type: string;
  split: string;
  realUser: boolean;
  renderMs: number;
  status: string;
  errorCount: number;
  warningCount: number;
  diagnosticCodes: string[];
  svgOk: boolean;
  violations: SvgViolation[];
  nanCount: number;
  budgetExceeded: boolean;
  honestStatus: boolean;
  crashed: boolean;
  crashMessage?: string;
  passed: boolean;
}

const argv = process.argv.slice(2);
const flag = (name: string) => argv.includes(`--${name}`);
const value = (name: string) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};

const realOnly = flag("real-only");
const strict = flag("strict");
const enforceBudget = !flag("no-budget");
const budgetMs = Number(value("budget-ms") ?? 2000);
const typeFilter = value("type");
const caseFilter = value("case");
const splitFilter = (value("split") as "train" | "holdout" | "all" | undefined) ?? "all";
const jsonOut = value("json");

const allGoals = (await loadGoals({
  case: caseFilter,
  type: typeFilter,
  split: splitFilter,
})) as (Goal & { provenance?: { kind?: string } })[];

const targets = realOnly ? allGoals.filter(isRealUserCase) : allGoals;
if (targets.length === 0) {
  console.error("Hard gate matched 0 cases.");
  process.exit(2);
}

const results: GateCaseResult[] = [];

for (const goal of targets) {
  const source = await sourceOf(goal.id);
  const start = performance.now();
  let status = "crashed";
  let svg = "";
  let diagnostics: { severity?: string; code?: string; message?: string }[] = [];
  let crashed = false;
  let crashMessage: string | undefined;

  try {
    const res = renderCase(goal, source) as {
      status?: string;
      svg?: string;
      diagnostics?: { severity?: string; code?: string; message?: string }[];
    };
    status = res.status ?? "unknown";
    svg = res.svg ?? "";
    diagnostics = res.diagnostics ?? [];
  } catch (err) {
    crashed = true;
    crashMessage = err instanceof Error ? err.message : String(err);
  }

  const renderMs = Math.round((performance.now() - start) * 10) / 10;
  const errorCount = diagnostics.filter((d) => d.severity === "error").length;
  const warningCount = diagnostics.filter((d) => d.severity === "warning").length;
  const diagnosticCodes = [...new Set(diagnostics.map((d) => d.code).filter(Boolean) as string[])];

  const integrity = svg
    ? checkSvgIntegrity(svg)
    : {
        ok: status === "invalid" && !crashed,
        violations:
          status === "invalid"
            ? []
            : [
                {
                  code: "EMPTY_OR_NON_SVG" as const,
                  message: `Engine returned empty SVG with status "${status}".`,
                },
              ],
        metrics: { viewBox: null, elementCount: 0, nanCount: 0, byteLength: 0 },
      };

  const budgetExceeded = renderMs > budgetMs;
  const honestStatus = !(status === "valid" && (!integrity.ok || errorCount > 0));
  const hasEngineBug = crashed || diagnosticCodes.includes("ENGINE_BUG");

  // Core hard gate rules:
  // 1. Never crash or throw ENGINE_BUG
  // 2. If SVG is emitted, it must pass integrity & XSS checks
  // 3. Status must be honest (never claim `valid` on broken SVG or error diagnostics)
  // 4. Must finish within budget when budget enforcement is active
  // 5. Under `--strict`, also fail on non-valid status (e.g. invalid/error)
  const passed =
    !hasEngineBug &&
    integrity.ok &&
    honestStatus &&
    (!enforceBudget || !budgetExceeded) &&
    (!strict || status === "valid");

  results.push({
    id: goal.id,
    type: goal.type,
    split: goal.split ?? "train",
    realUser: isRealUserCase(goal),
    renderMs,
    status,
    errorCount,
    warningCount,
    diagnosticCodes,
    svgOk: integrity.ok,
    violations: integrity.violations,
    nanCount: integrity.metrics.nanCount,
    budgetExceeded,
    honestStatus,
    crashed,
    crashMessage,
    passed,
  });
}

// Aggregate summary
const total = results.length;
const passedCount = results.filter((r) => r.passed).length;
const failed = results.filter((r) => !r.passed);
const crashedCount = results.filter((r) => r.crashed || r.diagnosticCodes.includes("ENGINE_BUG")).length;
const nanCases = results.filter((r) => r.nanCount > 0);
const xssCases = results.filter((r) => r.violations.some((v) => v.code.startsWith("XSS_")));
const dishonestCases = results.filter((r) => !r.honestStatus);
const slowCases = results.filter((r) => r.budgetExceeded);
const validCount = results.filter((r) => r.status === "valid").length;

const byType = new Map<
  string,
  { total: number; passed: number; valid: number; slow: number; maxMs: number }
>();
for (const r of results) {
  const cur = byType.get(r.type) ?? { total: 0, passed: 0, valid: 0, slow: 0, maxMs: 0 };
  cur.total += 1;
  if (r.passed) cur.passed += 1;
  if (r.status === "valid") cur.valid += 1;
  if (r.budgetExceeded) cur.slow += 1;
  if (r.renderMs > cur.maxMs) cur.maxMs = r.renderMs;
  byType.set(r.type, cur);
}

const stamp = engineStamp();
const report = {
  generatedAt: new Date().toISOString(),
  engine: stamp,
  options: { realOnly, strict, enforceBudget, budgetMs, typeFilter: typeFilter ?? null, splitFilter },
  summary: {
    total,
    passed: passedCount,
    failed: failed.length,
    valid: validCount,
    crashedOrEngineBug: crashedCount,
    nanCases: nanCases.length,
    xssCases: xssCases.length,
    dishonestValid: dishonestCases.length,
    slowCases: slowCases.length,
    maxRenderMs: Math.max(0, ...results.map((r) => r.renderMs)),
  },
  byType: Object.fromEntries(byType),
  cases: results,
};

await mkdir(outDir, { recursive: true });
const outTarget = jsonOut ? jsonOut : new URL("hard-gate.json", outDir);
await writeFile(outTarget, JSON.stringify(report, null, 2));

console.log(
  `\n=== Schematex Hard Gate (${stamp.version} @ ${stamp.commit}${stamp.dirty ? " dirty" : ""}) ===`,
);
console.log(
  `Cases: ${total} | Passed: ${passedCount}/${total} | Valid: ${validCount} | Crashes/ENGINE_BUG: ${crashedCount} | NaN: ${nanCases.length} | XSS: ${xssCases.length} | Dishonest valid: ${dishonestCases.length} | Slow (>${budgetMs}ms): ${slowCases.length}`,
);

console.log("\nBy Diagram Type:");
for (const [type, stats] of [...byType.entries()].sort((a, b) => b[1].maxMs - a[1].maxMs)) {
  console.log(
    `  ${type.padEnd(14)} pass=${stats.passed}/${stats.total}  valid=${stats.valid}/${stats.total}  slow=${stats.slow}  max=${stats.maxMs}ms`,
  );
}

if (failed.length > 0) {
  console.log("\nFailed Cases:");
  for (const f of failed.sort((a, b) => b.renderMs - a.renderMs)) {
    const reasons: string[] = [];
    if (f.crashed) reasons.push(`CRASH(${f.crashMessage})`);
    if (f.diagnosticCodes.includes("ENGINE_BUG")) reasons.push("ENGINE_BUG");
    if (!f.honestStatus) reasons.push("DISHONEST_VALID");
    if (f.budgetExceeded) reasons.push(`SLOW(${f.renderMs}ms > ${budgetMs}ms)`);
    for (const v of f.violations) reasons.push(`${v.code}${v.sample ? `[${v.sample}]` : ""}`);
    if (strict && f.status !== "valid") reasons.push(`STATUS=${f.status}`);
    console.log(`  [FAIL] ${f.id} (${f.type}, ${f.renderMs}ms, status=${f.status}) -> ${reasons.join("; ")}`);
  }
  process.exit(1);
}

console.log("\nAll hard-gate checks passed.");
