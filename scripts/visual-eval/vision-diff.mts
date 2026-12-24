/** Layer-2 AI-Native Vision A/B Diff Pipeline (diff-only, blind randomized A/B).
 *
 * Instead of storing giant SVG snapshots in git or grading unchanged drawings:
 *   1. Renders each selected case on-the-fly with BOTH `--base-entry` (default:
 *      built dist or another worktree) and the current working tree (`head`).
 *   2. Hashes both SVGs and ONLY rasterizes cases whose SVG actually changed.
 *   3. Randomizes A/B assignment per case, writing:
 *        - `<out>/<caseId>/A.png` & `<out>/<caseId>/B.png` (blind images for Vision AI)
 *        - `<out>/vision-packet.json` (blind metadata + domain rubric, NO base/head reveal)
 *        - `<out>/judge-prompt.md` (ready for Neon / Opus blind A/B vision review)
 *        - `<out>/blind-key.json` (kept separate; used by `--reveal` to unblind verdicts)
 *
 * Usage:
 *   node_modules/.bin/vite-node scripts/visual-eval/vision-diff.mts \
 *     --base-entry /path/to/base/dist/index.js \
 *     --type circuit --real-only --out preview/visual-eval/vision-diff
 *
 * Unblind verdicts & write findings:
 *   node_modules/.bin/vite-node scripts/visual-eval/vision-diff.mts \
 *     --reveal preview/visual-eval/vision-diff \
 *     --verdicts preview/visual-eval/vision-diff/verdicts.json
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Resvg } from "@resvg/resvg-js";
import { loadGoals, sourceOf, renderCase, engineStamp, type Goal } from "./lib.mts";
import { checkSvgIntegrity, isRealUserCase } from "./svg-integrity.ts";

const DOMAIN_RUBRICS: Record<string, string[]> = {
  circuit: [
    "Symbol correctness: IEEE/IEC symbols oriented properly (especially ground pointing down, VCC pointing up, op-amps, relays, fuses, regulators).",
    "Signal & power flow: Clean left-to-right signal flow and distinct top/bottom power/ground rails without wires cutting randomly through component bodies.",
    "Routing & junctions: Orthogonal wires with clear junction dots vs crossings; NO ambiguous 4-way crossings or fake electrical shorts between separate nets.",
    "Readability: Component designators (R1/U1/F1), values, pin labels, and group titles are legible with zero colliding text.",
  ],
  sld: [
    "Bus & feeder hierarchy: Utility/generation sources cleanly separated from buses, breakers, transformers, and loads with standard ANSI/IEC single-line symbols.",
    "Transfer switches & interlocks: Dual-source / ATS / bus-tie paths are unambiguous and clearly labeled.",
    "No overlapping bus labels, breaker ratings, or crossed feeder tags.",
  ],
  logic: [
    "Gate & flip-flop symbols: Standard IEEE/IEC gate shapes with all declared inputs (including DFF CLK/RST) visibly connected—no dropped wires.",
    "Signal readability: Clear left-to-right combinational/sequential flow, unambiguous junctions, and readable pin/net labels.",
  ],
  genogram: [
    "McGoldrick clinical notation: Accurate male/female/deceased/index symbols, distinct union/divorce/conflict lines, and clear generation rows.",
    "Family grouping: Siblings stay ordered under parents without tangled crossing descent lines or overlapping biographical labels.",
  ],
  floorplan: [
    "Spatial plausibility: Rooms, walls, doors, stairs, and fixtures fit inside boundaries without overlapping walls or floating furniture.",
    "Dimensions & labels: Room names, areas, and scale annotations remain legible and uncluttered.",
  ],
  default: [
    "Completeness: All declared entities, groups, and connections from the DSL appear cleanly.",
    "Geometry & routing: Zero overlapping nodes/text, no broken/clipped canvas bounds, clean connection paths.",
    "Professional clarity: Visual hierarchy and label readability meet domain standards on first glance.",
  ],
};

function hashSvg(svg: string): string {
  return createHash("sha256").update(svg.trim()).digest("hex").slice(0, 16);
}

function rasterizeToBuffer(svg: string, width = 1400): Buffer {
  return new Resvg(svg, { background: "white", fitTo: { mode: "width", value: width } })
    .render()
    .asPng();
}

const argv = process.argv.slice(2);
const flag = (name: string) => argv.includes(`--${name}`);
const value = (name: string) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};

// Mode 2: Unblind verdicts from Neon / Opus vision reviews
const revealDir = value("reveal");
if (revealDir) {
  const verdictsFile = value("verdicts");
  if (!verdictsFile) {
    console.error("Usage: --reveal <diffDir> --verdicts <verdicts.json>");
    process.exit(2);
  }
  const key: Record<string, { A: "base" | "head"; B: "base" | "head"; type: string; title: string }> =
    JSON.parse(await readFile(resolve(revealDir, "blind-key.json"), "utf8"));
  const verdicts: {
    judge: string;
    caseId: string;
    winner: "A" | "B" | "tie";
    severity?: "improved" | "neutral" | "regression" | "blocker";
    notes: string;
  }[] = JSON.parse(await readFile(resolve(verdictsFile), "utf8"));

  const unblinded = verdicts.map((v) => {
    const map = key[v.caseId];
    if (!map) return { ...v, resolvedWinner: "unknown" as const };
    const resolvedWinner =
      v.winner === "tie" ? "tie" : map[v.winner];
    return {
      ...v,
      type: map.type,
      title: map.title,
      resolvedWinner,
    };
  });

  const summary = {
    headWins: unblinded.filter((u) => u.resolvedWinner === "head").length,
    baseWins: unblinded.filter((u) => u.resolvedWinner === "base").length,
    ties: unblinded.filter((u) => u.resolvedWinner === "tie").length,
    verdicts: unblinded,
  };
  await writeFile(resolve(revealDir, "unblinded-report.json"), JSON.stringify(summary, null, 2));
  console.log(
    `Unblinded ${unblinded.length} verdict(s): head wins=${summary.headWins}, base wins=${summary.baseWins}, ties=${summary.ties}`,
  );
  process.exit(0);
}

// Mode 1: Generate blind A/B diff packet
const baseEntry = value("base-entry");
if (!baseEntry) {
  console.error("Missing --base-entry <path-to-base-dist-index.js> (or pass --reveal <dir> --verdicts <file>).");
  process.exit(2);
}

const outPath = resolve(value("out") ?? "preview/visual-eval/vision-diff");
const realOnly = flag("real-only");
const includeUnchanged = flag("include-unchanged");
const typeFilter = value("type");
const caseFilter = value("case");
const splitFilter = (value("split") as "train" | "holdout" | "all" | undefined) ?? "all";
const width = Number(value("width") ?? 1400);

const baseMod = (await import(pathToFileURL(resolve(baseEntry)).href)) as {
  renderResult: (source: string, opts: { type: string }) => { status?: string; svg?: string; diagnostics?: unknown[] };
};
if (typeof baseMod.renderResult !== "function") {
  console.error(`Base entry ${baseEntry} does not export renderResult()`);
  process.exit(2);
}

const allGoals = (await loadGoals({
  case: caseFilter,
  type: typeFilter,
  split: splitFilter,
})) as (Goal & { provenance?: { kind?: string } })[];

const targets = realOnly ? allGoals.filter(isRealUserCase) : allGoals;
await mkdir(outPath, { recursive: true });

const blindKey: Record<
  string,
  { A: "base" | "head"; B: "base" | "head"; type: string; title: string; baseHash: string; headHash: string }
> = {};

const packetItems: {
  caseId: string;
  type: string;
  title: string;
  goal: string;
  rubric: string[];
  caseRubric: { id: string; severity: string; must: string }[];
  imageA: string;
  imageB: string;
  integrityA: { ok: boolean; status: string; violations: string[] };
  integrityB: { ok: boolean; status: string; violations: string[] };
}[] = [];

let unchangedCount = 0;

for (const goal of targets) {
  const source = await sourceOf(goal.id);

  const safeRender = (fn: () => { status?: string; svg?: string }) => {
    try {
      const r = fn();
      return { status: r.status ?? "unknown", svg: r.svg ?? "", crashed: false };
    } catch (e) {
      return { status: "crashed", svg: "", crashed: true, error: e instanceof Error ? e.message : String(e) };
    }
  };

  const baseRes = safeRender(() => baseMod.renderResult(source, { type: goal.type }));
  const headRes = safeRender(() => renderCase(goal, source) as { status?: string; svg?: string });

  const baseHash = hashSvg(baseRes.svg || baseRes.status);
  const headHash = hashSvg(headRes.svg || headRes.status);

  if (baseHash === headHash && !includeUnchanged) {
    unchangedCount += 1;
    continue;
  }

  const caseOutDir = resolve(outPath, goal.id);
  await mkdir(caseOutDir, { recursive: true });

  // Cryptographically unbiased coin flip for A/B blind assignment
  const headIsA = (randomBytes(1)[0] & 1) === 1;
  const sideA = headIsA ? headRes : baseRes;
  const sideB = headIsA ? baseRes : headRes;

  const checkA = checkSvgIntegrity(sideA.svg);
  const checkB = checkSvgIntegrity(sideB.svg);

  const imgAPath = resolve(caseOutDir, "A.png");
  const imgBPath = resolve(caseOutDir, "B.png");
  const placeholderSvg = (label: string) =>
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 200"><rect width="800" height="200" fill="#fff1f2"/><text x="40" y="110" font-family="sans-serif" font-size="24" fill="#9f1239">${label}</text></svg>`;

  const safeRasterize = (svg: string, status: string, ok: boolean) => {
    try {
      if (!svg || !ok) return rasterizeToBuffer(placeholderSvg(`INVALID / BROKEN SVG (status=${status})`), width);
      return rasterizeToBuffer(svg, width);
    } catch {
      return rasterizeToBuffer(placeholderSvg(`RASTERIZE FAILED (status=${status})`), width);
    }
  };

  await writeFile(imgAPath, safeRasterize(sideA.svg, sideA.status, checkA.ok));
  await writeFile(imgBPath, safeRasterize(sideB.svg, sideB.status, checkB.ok));

  blindKey[goal.id] = {
    A: headIsA ? "head" : "base",
    B: headIsA ? "base" : "head",
    type: goal.type,
    title: goal.title,
    baseHash,
    headHash,
  };

  packetItems.push({
    caseId: goal.id,
    type: goal.type,
    title: goal.title,
    goal: goal.goal,
    rubric: DOMAIN_RUBRICS[goal.type] ?? DOMAIN_RUBRICS.default,
    caseRubric: goal.rubric,
    imageA: imgAPath,
    imageB: imgBPath,
    integrityA: {
      ok: checkA.ok,
      status: sideA.status,
      violations: checkA.violations.map((v) => v.code),
    },
    integrityB: {
      ok: checkB.ok,
      status: sideB.status,
      violations: checkB.violations.map((v) => v.code),
    },
  });
}

const packet = {
  generatedAt: new Date().toISOString(),
  headEngine: engineStamp(),
  totalScanned: targets.length,
  changedCount: packetItems.length,
  unchangedCount,
  items: packetItems,
};

await writeFile(resolve(outPath, "vision-packet.json"), JSON.stringify(packet, null, 2));
await writeFile(resolve(outPath, "blind-key.json"), JSON.stringify(blindKey, null, 2));

const promptLines = [
  "# Blind A/B Vision Review Packet",
  "",
  "Inspect `imageA` and `imageB` for each changed diagram case below. Do NOT guess which version is newer.",
  "Grade strictly on domain correctness, routing clarity, symbol orientation, and label legibility.",
  "Return a JSON array of `{ judge, caseId, winner: 'A' | 'B' | 'tie', severity: 'improved' | 'neutral' | 'regression' | 'blocker', notes }`.",
  "",
  ...packetItems.flatMap((item) => [
    `## ${item.caseId} (${item.type})`,
    `- Title: ${item.title}`,
    `- Image A: ${item.imageA} (integrityOk=${item.integrityA.ok}, status=${item.integrityA.status})`,
    `- Image B: ${item.imageB} (integrityOk=${item.integrityB.ok}, status=${item.integrityB.status})`,
    `- Domain checklist:`,
    ...item.rubric.map((r) => `  - ${r}`),
    "",
  ]),
];
await writeFile(resolve(outPath, "judge-prompt.md"), promptLines.join("\n"));

console.log(
  `Vision Diff Packet written to ${outPath}: scanned=${targets.length}, changed=${packetItems.length}, unchanged=${unchangedCount}`,
);
