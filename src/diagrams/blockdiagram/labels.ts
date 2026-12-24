import { labelOverlap, type LabelBox, type LabelPoint } from "../../core/label-placement";

export interface LabelRequest {
  points: LabelPoint[];
  width: number;
  height: number;
}

export interface PlacedLabel {
  x: number;
  y: number;
  /** Overlap that could not be avoided, in px². */
  overlap: number;
}

const WIRE_GAP = 4;
const STEP = 8;

const grow = (b: LabelBox, by: number): LabelBox => ({
  x: b.x - by,
  y: b.y - by,
  width: b.width + by * 2,
  height: b.height + by * 2,
});

const wireBoxes = (points: readonly LabelPoint[]): LabelBox[] =>
  points.slice(1).map((b, i) => {
    const a = points[i]!;
    return grow(
      {
        x: Math.min(a.x, b.x),
        y: Math.min(a.y, b.y),
        width: Math.abs(a.x - b.x),
        height: Math.abs(a.y - b.y),
      },
      2
    );
  });

/** Set each label beside its own wire, clear of everything already drawn. */
export function placeWireLabels(
  requests: readonly LabelRequest[],
  wires: readonly (readonly LabelPoint[])[],
  solids: readonly LabelBox[]
): PlacedLabel[] {
  const lines = wires.flatMap(wireBoxes);
  const taken = solids.map((b) => grow(b, 4));
  const result: PlacedLabel[] = requests.map(() => ({ x: 0, y: 0, overlap: 0 }));

  const candidates = ({ points, width, height }: LabelRequest): (LabelPoint & { cost: number })[] => {
    const list: (LabelPoint & { cost: number })[] = [];
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1]!;
      const b = points[i]!;
      const level = a.y === b.y;
      const length = level ? Math.abs(a.x - b.x) : Math.abs(a.y - b.y);
      const extent = level ? width : height;
      const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      const reach = Math.max(0, (length - extent) / 2);
      const squeeze = Math.max(0, extent - length) * 0.25;
      for (let d = 0; d <= reach + STEP; d += STEP) {
        for (const along of d ? [-d, d] : [0]) {
          for (const flip of [0, 1]) {
            const off = (level ? height : width) / 2 + WIRE_GAP;
            const cost = d * 0.06 + squeeze + flip * 5 + (level ? 0 : 9);
            list.push(
              level
                ? { x: mid.x + along, y: mid.y + (flip ? off : -off), cost }
                : { x: mid.x + (flip ? -off : off), y: mid.y + along, cost }
            );
          }
        }
      }
    }
    return list;
  };

  const boxAt = (p: LabelPoint, r: LabelRequest): LabelBox => ({
    x: p.x - r.width / 2,
    y: p.y - r.height / 2,
    width: r.width,
    height: r.height,
  });
  const clash = (box: LabelBox): number =>
    taken.reduce((sum, o) => sum + labelOverlap(box, o) * 4, 0) +
    lines.reduce((sum, o) => sum + labelOverlap(box, o), 0);

  // The label with the fewest free places chooses first.
  const queue = requests
    .map((request, index) => {
      const options = candidates(request).map((p) => ({ p, clash: clash(boxAt(p, request)) }));
      return { request, index, options, free: options.filter((o) => o.clash === 0).length };
    })
    .sort((a, b) => a.free - b.free || a.index - b.index);
  for (const { request, index, options } of queue) {
    let best: { p: LabelPoint; overlap: number; score: number } | undefined;
    for (const { p, clash: fixed } of options) {
      const box = boxAt(p, request);
      const overlap = fixed ? clash(box) : taken.slice(solids.length)
        .reduce((sum, o) => sum + labelOverlap(box, o) * 4, 0);
      // A foreign wire skimming the far side makes ownership ambiguous.
      const near = lines.reduce((n, o) => n + (labelOverlap(grow(box, 6), o) > 0 ? 1 : 0), 0);
      // So does another wire's label directly above or below.
      const stacked = taken.slice(solids.length)
        .reduce((n, o) => n + (labelOverlap(grow(box, 12), o) > 0 ? 1 : 0), 0);
      const score = p.cost + Math.max(0, near - 1) * 2 + stacked * 8 + (overlap ? 1000 + overlap : 0);
      if (!best || score < best.score) best = { p, overlap, score };
    }
    if (!best) continue;
    result[index] = { x: best.p.x, y: best.p.y, overlap: best.overlap };
    taken.push(grow(boxAt(best.p, request), 3));
  }
  return result;
}
