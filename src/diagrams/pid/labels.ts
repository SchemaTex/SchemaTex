import { estimateTextWidth, wrapTextToWidth } from "../../core/text-metrics";
import { boxesOverlap, padBox, runLength, segmentBox, segmentsOf } from "./geometry";
import type { PidBox, PidLabel, PidLayoutLine, PidLine, PidPoint } from "./types";

export const TAG_FONT = 11;
export const TAG_LINE = 14;
export const TAG_WRAP = 124;
const NOTE_FONT = 9.5;
const NOTE_LINE = 11;
const NOTE_WRAP = 104;
/** Text beside a vertical pipe and this close to a horizontal one reads as the label of the latter. */
const NOTE_REACH = 12;

export function textBlock(
  lines: string[],
  x: number,
  y: number,
  anchor: PidLabel["anchor"],
  font: number,
  lineHeight: number,
  fontWeight = 400
): PidLabel {
  // Viewers substitute fonts; reserve a little more than the estimate.
  const width = Math.max(...lines.map((line) => estimateTextWidth(line, font, { fontWeight }))) * 1.14;
  const left = anchor === "middle" ? x - width / 2 : anchor === "end" ? x - width : x;
  return {
    lines, x, y, anchor,
    box: { left, right: left + width, top: y - font * 0.8, bottom: y + (lines.length - 1) * lineHeight + font * 0.25 },
  };
}

/** Wrap without cutting a long compound word or stranding a unit on its own line. */
export function wrapBold(text: string, font: number, target: number): string[] {
  const bold = { fontWeight: 600 };
  const longestWord = Math.max(...text.split(/\s+/).map((word) => estimateTextWidth(word, font, bold))) + 1;
  const fit = (width: number) => wrapTextToWidth(text, font, Math.max(width, Math.min(target * 1.6, longestWord)), bold);
  const options = [1, 0.8, 0.7, 0.6].map((share) => fit(target * share));
  const tail = (lines: string[]) => (lines.length === 1 ? Infinity : lines[lines.length - 1]!.length);
  return options.find((lines) => tail(lines) > 4) ?? options.reduce((best, lines) => (tail(lines) > tail(best) ? lines : best));
}

/** Authored text for a pipe, from the fullest wording down to the size alone. */
function wordings(line: PidLine, serviceShownElsewhere: boolean): string[][] {
  const service = serviceShownElsewhere ? undefined : line.service;
  const full = [line.size, service].filter(Boolean).join(" · ");
  const options = [
    ...(full ? [[full], wrapTextToWidth(full, NOTE_FONT, NOTE_WRAP), wrapTextToWidth(full, NOTE_FONT, NOTE_WRAP * 0.7)] : []),
    ...(line.size && service ? [[line.size]] : []),
  ];
  return options.filter((lines) => lines.length <= 3 && lines.every((l) => estimateTextWidth(l, NOTE_FONT) <= 190));
}

/**
 * Give every pipe its line-number tag, or its size and service, on a stretch
 * of that same pipe where the text touches no symbol, line or other text.
 */
export function placeCallouts(
  lines: PidLayoutLine[],
  occupied: PidBox[],
  otherPaths: PidPoint[][],
  namedByFlag: Set<string>
): void {
  const strokes = [...lines.map((line) => line.points), ...otherPaths]
    .flatMap(segmentsOf)
    .map(([a, b]) => segmentBox(a, b, 2));
  const taken = [...occupied];
  const claim = (line: PidLayoutLine, callout: NonNullable<PidLayoutLine["callout"]>) => {
    line.callout = callout;
    taken.push(padBox(callout.box, 3));
  };
  const clear = (box: PidBox, obstacles: PidBox[]) => obstacles.every((o) => !boxesOverlap(box, o));

  // Line-number tags sit on the pipe, so they claim space first.
  for (const line of lines) {
    if (!line.line.tag) continue;
    const width = Math.max(28, line.line.tag.length * 6);
    const options = longestFirst(segmentsOf(line.points)).flatMap(([a, b]) =>
      [0.5, 0.25, 0.75].map((t) => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t }))
    ).map((at) => ({
      lines: [line.line.tag!], x: at.x, y: at.y + 3, anchor: "middle" as const, boxed: true,
      box: { left: at.x - width / 2, right: at.x + width / 2, top: at.y - 8, bottom: at.y + 6 },
    }));
    claim(line, options.find((option) => clear(option.box, taken)) ?? options[0]!);
  }

  for (const line of lines) {
    if (line.line.tag) continue;
    const others = lines.filter((other) => other !== line).flatMap((other) => segmentsOf(other.points));
    const stretches = longestFirst(splitAt(line.points, others.flat()));
    const isShared = ([a, b]: [PidPoint, PidPoint]) => {
      const middle = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      return others.some(([c, d]) => liesOn(middle, c, d) && (c.x === d.x) === (a.x === b.x));
    };
    // Text beside a run that several pipes share does not say which it means,
    // so a pipe's own stretch wins even if only the size fits there.
    const own = stretches.filter((stretch) => !isShared(stretch));
    const texts = wordings(line.line, namedByFlag.has(line.line.id));
    const underlinesOther = (box: PidBox) => others.some(([c, d]) =>
      c.y === d.y && c.y > box.top - NOTE_REACH && c.y < box.bottom + NOTE_REACH &&
      Math.min(box.right, Math.max(c.x, d.x)) - Math.max(box.left, Math.min(c.x, d.x)) > (box.right - box.left) / 2);
    const attempts = [
      { runs: own, strict: true },
      { runs: own, strict: false },
      { runs: stretches.filter(isShared), strict: false },
    ].flatMap((attempt) => texts.map((text) => ({ ...attempt, text })));
    search: for (const { text, runs, strict } of attempts) {
      const height = text.length * NOTE_LINE;
      for (const [a, b] of runs) {
        const horizontal = a.y === b.y;
        for (const t of [0.5, 0.35, 0.65, 0.2, 0.8]) {
          const x = a.x + (b.x - a.x) * t;
          const y = a.y + (b.y - a.y) * t;
          const spots = horizontal
            ? [[x, y - 6 - height + NOTE_LINE, "middle"], [x, y + 13, "middle"]] as const
            : [[x + 6, y - height / 2 + 8, "start"]] as const;
          for (const [sx, sy, anchor] of spots) {
            const label = textBlock(text, sx, sy, anchor, NOTE_FONT, NOTE_LINE);
            const overhang = horizontal
              ? label.box.right - label.box.left > Math.abs(b.x - a.x) + 30
              : height > Math.abs(b.y - a.y) + 10;
            if (overhang || !clear(label.box, taken) || !clear(label.box, strokes)) continue;
            if (strict && !horizontal && underlinesOther(label.box)) continue;
            claim(line, { ...label, boxed: false });
            break search;
          }
        }
      }
    }
  }
}

function longestFirst(segments: Array<[PidPoint, PidPoint]>): Array<[PidPoint, PidPoint]> {
  return segments.sort((p, q) => runLength(...q) - runLength(...p));
}

function liesOn(p: PidPoint, a: PidPoint, b: PidPoint): boolean {
  return p.x >= Math.min(a.x, b.x) && p.x <= Math.max(a.x, b.x) && p.y >= Math.min(a.y, b.y) && p.y <= Math.max(a.y, b.y);
}

/** Segments of a route, cut where one of `cuts` lies on it. */
function splitAt(points: PidPoint[], cuts: PidPoint[]): Array<[PidPoint, PidPoint]> {
  return segmentsOf(points).flatMap(([a, b]) => {
    const inner = cuts.filter((p) => liesOn(p, a, b)).sort((p, q) => runLength(a, p) - runLength(a, q));
    return segmentsOf([a, ...inner, b]).filter((segment) => runLength(...segment) > 0);
  });
}
