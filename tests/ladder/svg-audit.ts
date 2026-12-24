import { estimateTextWidth } from "../../src/core/text-metrics";
import { TEXT_STYLES } from "../../src/diagrams/ladder/typography";

interface Box {
  label: string;
  left: number;
  right: number;
  top: number;
  bottom: number;
}

const SYMBOL_LABEL = { className: "lt-ladder-symbol-label", size: 10, weight: 700, family: "sans", anchor: "middle" };
const STYLES = new Map(
  [...Object.values(TEXT_STYLES), SYMBOL_LABEL].map((style) => [style.className as string, style]),
);

function attrs(source: string): Record<string, string> {
  return Object.fromEntries([...source.matchAll(/([\w-]+)="([^"]*)"/g)].map((m) => [m[1]!, m[2]!]));
}

function decode(text: string): string {
  return text.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, "&");
}

function elements(svg: string, tag: string, className: string): Record<string, string>[] {
  return [...svg.matchAll(new RegExp(`<${tag}\\b([^>]*)>`, "g"))]
    .map((m) => attrs(m[1]!))
    .filter((a) => a.class?.split(" ").includes(className));
}

function overlaps(a: Box, b: Box): boolean {
  return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
}

function within(inner: Box, outer: Box): boolean {
  return inner.left >= outer.left && inner.right <= outer.right && inner.top >= outer.top && inner.bottom <= outer.bottom;
}

function textBoxes(svg: string): Array<Box & { className: string }> {
  return [...svg.matchAll(/<text\b([^>]*)>([\s\S]*?)<\/text>/g)].flatMap((m) => {
    const parent = attrs(m[1]!);
    const className = parent.class ?? "";
    const style = STYLES.get(className);
    if (!style) throw new Error(`Text class without a known style: "${className}"`);
    const spans = [...m[2]!.matchAll(/<tspan\b([^>]*)>([\s\S]*?)<\/tspan>/g)];
    const lines = spans.length > 0 ? spans.map((s) => ({ at: attrs(s[1]!), raw: s[2]! })) : [{ at: parent, raw: m[2]! }];
    return lines.map(({ at, raw }) => {
      const label = decode(raw);
      const width = estimateTextWidth(label, style.size, {
        fontWeight: style.weight,
        monospace: style.family.includes("monospace"),
      });
      const x = Number(at.x);
      const y = Number(at.y);
      const left = style.anchor === "start" ? x : style.anchor === "end" ? x - width : x - width / 2;
      return { label, className, left, right: left + width, top: y - style.size * 0.78, bottom: y + style.size * 0.22 };
    });
  });
}

function lineBox(a: Record<string, string>, pad: number): Box {
  const [x1, x2, y1, y2] = [a.x1, a.x2, a.y1, a.y2].map(Number) as [number, number, number, number];
  return {
    label: a.class ?? "",
    left: Math.min(x1, x2) - (x1 === x2 ? pad : 0),
    right: Math.max(x1, x2) + (x1 === x2 ? pad : 0),
    top: Math.min(y1, y2) - (y1 === y2 ? pad : 0),
    bottom: Math.max(y1, y2) + (y1 === y2 ? pad : 0),
  };
}

/** Every way painted text can collide with something, read back from the SVG. */
export function auditSvg(svg: string): string[] {
  const findings: string[] = [];
  const texts = textBoxes(svg);
  const [, , width, height] = svg.match(/viewBox="([^"]*)"/)![1]!.split(" ").map(Number) as [number, number, number, number];
  const canvas: Box = { label: "viewBox", left: 0, right: width, top: 0, bottom: height };
  const rails = elements(svg, "line", "lt-ladder-rail").map((a) => lineBox(a, 2));
  const strokes = [
    ...elements(svg, "line", "lt-ladder-wire"),
    ...elements(svg, "line", "lt-ladder-element"),
    ...elements(svg, "line", "lt-ladder-fb-rule"),
  ].map((a) => lineBox(a, 1));
  const blocks = elements(svg, "rect", "lt-ladder-fb").map((a): Box => ({
    label: "block",
    left: Number(a.x),
    right: Number(a.x) + Number(a.width),
    top: Number(a.y),
    bottom: Number(a.y) + Number(a.height),
  }));

  if (rails.length !== 2) findings.push(`expected 2 rails, found ${rails.length}`);
  texts.forEach((text, i) => {
    if (!within(text, canvas)) findings.push(`outside viewBox: ${text.label}`);
    for (const other of texts.slice(i + 1)) {
      if (overlaps(text, other)) findings.push(`text on text: ${text.label} | ${other.label}`);
    }
    for (const rail of rails) if (overlaps(text, rail)) findings.push(`text on rail: ${text.label}`);
    for (const block of blocks) {
      if (overlaps(text, block) && !within(text, block)) findings.push(`text on block border: ${text.label}`);
    }
    if (text.className !== SYMBOL_LABEL.className) {
      for (const stroke of strokes) if (overlaps(text, stroke)) findings.push(`text on stroke: ${text.label}`);
    }
  });
  blocks.forEach((block, i) => {
    for (const other of blocks.slice(i + 1)) if (overlaps(block, other)) findings.push("block on block");
    for (const rail of rails) if (overlaps(block, rail)) findings.push("block on rail");
  });
  return findings;
}

/** All painted text, whitespace removed, so wrapped sentences still compare whole. */
export function paintedText(svg: string): string {
  return [...svg.matchAll(/<text\b[^>]*>([\s\S]*?)<\/text>/g)]
    .map((m) => decode(m[1]!.replace(/<[^>]*>/g, "")))
    .join("")
    .replace(/\s+/g, "");
}
