#!/usr/bin/env node
/**
 * Validate every published gallery example in website/content/examples/*.mdx.
 * Run after `npm run build` so `dist/index.js` is populated.
 */
import { renderResult } from "../dist/index.js";
import { readdirSync, readFileSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const examplesDir = join(__dirname, "../website/content/examples");

function extractFrontmatterDsl(source) {
  const fm = source.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!fm) return null;
  const lines = fm[1].split(/\r?\n/);
  const idx = lines.findIndex((line) => /^dsl:\s*\|[+-]?\s*$/.test(line));
  if (idx === -1) return null;

  const block = [];
  for (let i = idx + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line === "" || /^[ \t]+/.test(line)) {
      block.push(line);
    } else {
      break;
    }
  }
  const nonEmpty = block.filter((line) => line.trim() !== "");
  if (nonEmpty.length === 0) return "";
  const indent = Math.min(...nonEmpty.map((line) => line.match(/^[ \t]*/)[0].length));
  return block.map((line) => (line.length >= indent ? line.slice(indent) : "")).join("\n").trimEnd();
}

const files = readdirSync(examplesDir)
  .filter((name) => name.endsWith(".mdx"))
  .sort();

let fail = 0;
for (const file of files) {
  const slug = file.replace(/\.mdx$/, "");
  const source = readFileSync(join(examplesDir, file), "utf8");
  const dsl = extractFrontmatterDsl(source);
  if (dsl === null) {
    fail++;
    console.error(`✗ ${slug}: missing frontmatter dsl: | block`);
    continue;
  }
  try {
    const result = renderResult(dsl);
    if (!result.ok || result.status !== "valid") {
      fail++;
      const msg = result.diagnostics.map((d) => `[${d.code}] ${d.message}`).join("; ") || result.status;
      console.error(`✗ ${slug}: ${msg}`);
    } else {
      console.log(`✓ ${slug}`);
    }
  } catch (e) {
    fail++;
    console.error(`✗ ${slug}: ${e.message}`);
  }
}

console.log(`\n${files.length - fail}/${files.length} pass`);
if (fail > 0) {
  process.exit(1);
}
