import type { SLDConnection } from "../../core/types";
import type { SLDRanking } from "./ranks";

/** Horizontal room a device needs on its own row, measured from its centre. */
export interface Extent {
  left: number;
  right: number;
}
/** A device drawn sideways, with everything it is wired to. */
export interface LateralLink {
  id: string;
  ends: string[];
}
export interface ColumnInput {
  ids: string[];
  ranking: SLDRanking;
  isBus: (id: string) => boolean;
  laterals: LateralLink[];
  /** Relay to switchgear links: the relay sits beside the device it trips. */
  control: SLDConnection[];
  /** Devices wired into this one, and where its input terminals sit. */
  supplies: (id: string) => string[];
  ports: (id: string) => readonly number[];
  /** Changeover supplies as [normal, standby]; the normal one reads first. */
  changeovers: [string, string][];
}
/** A series run of devices sharing one vertical line. */
interface Column {
  members: string[];
  /** Rows on which the column holds a device or a passing conductor. */
  top: number;
  bottom: number;
}
interface Wire {
  hi: number;
  lo: number;
  hiBus: boolean;
  /** The conductor drops straight onto the bar wherever its supply stands. */
  loBus: boolean;
  hiRank: number;
  loRank: number;
}
export interface ColumnPlan {
  columns: Column[];
  columnOf: Map<string, number>;
  wires: Wire[];
  /** Columns from left to right. */
  sequence: number[];
  /** Columns that land on each bar without passing foreign equipment. */
  taps: Map<string, number[]>;
  /** Devices that branch to more than one bar. */
  splits: Set<string>;
  /** Lateral devices sitting directly between two bars, left bar first. */
  bridges: Map<string, [string, string]>;
}

/** Bar length beyond its outermost tap. */
export const BAR_OVERHANG = 36;
const CONDUCTOR = 7;
/** Bound on ordering work, in row/column comparisons. */
const SEARCH_BUDGET = 20_000_000;

/** Group devices into columns and find a left-to-right order free of conflicts. */
export function planColumns(input: ColumnInput): ColumnPlan {
  const { ids, ranking, isBus } = input;
  const { levels, links, lateral } = ranking;
  const ups = new Map<string, string[]>(ids.map((id) => [id, []]));
  const downs = new Map<string, string[]>(ids.map((id) => [id, []]));
  for (const l of links) {
    ups.get(l.lo)!.push(l.hi);
    downs.get(l.hi)!.push(l.lo);
  }
  const tied = new Set(input.laterals.flatMap((l) => [l.id, ...l.ends]));
  const looped = new Set(ranking.feedback.flatMap((e) => [e.from, e.to]));
  const inline = (id: string) => !lateral.has(id) &&
    (!isBus(id) || (!tied.has(id) && !looped.has(id) && ups.get(id)!.length === 1 && downs.get(id)!.length === 1));
  const byLevel = [...ids].sort((a, b) => levels.get(a)! - levels.get(b)!);
  const head = new Map(ids.map((id) => [id, id]));
  for (const id of byLevel) {
    const [up, other] = ups.get(id)!;
    if (up !== undefined && other === undefined && downs.get(up)!.length === 1 && inline(id) && inline(up))
      head.set(id, head.get(up)!);
  }
  const columnOf = new Map<string, number>();
  const columns: Column[] = [];
  for (const id of ids) {
    if (head.get(id) !== id) continue;
    const members = byLevel.filter((m) => head.get(m) === id);
    for (const m of members) columnOf.set(m, columns.length);
    columns.push({ members, top: levels.get(id)!, bottom: levels.get(members[members.length - 1]!)! });
  }
  const at = (id: string) => columnOf.get(id)!;
  // A device that branches to several bars enters each at its own centre.
  const splits = new Set(ids.filter((id) => !isBus(id) && downs.get(id)!.filter(isBus).length > 1));
  const wires: Wire[] = links
    .filter((l) => at(l.hi) !== at(l.lo))
    .map((l) => ({
      hi: at(l.hi), lo: at(l.lo), hiBus: isBus(l.hi),
      loBus: isBus(l.lo) && !splits.has(l.hi),
      hiRank: levels.get(l.hi)!, loRank: levels.get(l.lo)!,
    }));
  const supplies = columns.map((_, c) => wires.filter((w) => w.lo === c).length);
  // A conductor that skips rows occupies its column there too. It drops at the
  // load below a bar or a branch, and at the supply above a merge.
  const own = columns.map((c) => ({ ...c }));
  for (const w of wires) {
    if (w.hiBus || (!w.loBus && supplies[w.lo] === 1)) columns[w.lo]!.top = Math.min(columns[w.lo]!.top, w.hiRank + 1);
    else columns[w.hi]!.bottom = Math.max(columns[w.hi]!.bottom, w.loRank - 1);
  }

  const n = columns.length;
  const rows = Math.max(...levels.values()) + 1;
  const covers = new Uint8Array(n * rows), runs = new Uint8Array(n * rows);
  columns.forEach((c, i) => {
    for (let r = c.top; r <= c.bottom; r++) {
      covers[i * rows + r] = 1;
      if (r < c.bottom) runs[i * rows + r] = 1;
    }
  });
  for (const w of wires) {
    if (w.hiBus) runs[w.lo * rows + w.hiRank] = 1;
    if (w.loBus) runs[w.hi * rows + w.loRank - 1] = 1;
  }
  const bars = ids.filter(isBus).map((id) => {
    const column = at(id), rank = levels.get(id)!;
    const drops = wires.filter((w) => w.hi === column && w.hiBus && w.hiRank === rank);
    // Equipment supplied by several bars can only hang under one of them.
    const shared = (w: Wire) => wires.some((o) => o.lo === w.lo && o.hiBus && o.hi !== column);
    return {
      id, column, rank,
      loads: drops.filter((w) => !shared(w)).map((w) => w.lo),
      feeds: [
        ...wires.filter((w) => w.lo === column && w.loBus && w.loRank === rank).map((w) => w.hi),
        ...drops.filter(shared).map((w) => w.lo),
      ],
    };
  });
  const barOf = new Map(bars.map((b) => [b.id, b]));
  const laterals = input.laterals.map((l) => ({
    column: at(l.id), rank: levels.get(l.id)!,
    first: Math.min(...l.ends.map(at)), second: Math.max(...l.ends.map(at)),
    ends: l.ends.map((id) => ({ column: at(id), loads: barOf.get(id)?.loads ?? [] })),
  }));
  const siblings: [number, number][] = [];
  const families = new Map<string, number[]>();
  for (const w of wires) {
    families.set(`below ${w.hi}`, [...(families.get(`below ${w.hi}`) ?? []), w.lo]);
    families.set(`above ${w.lo}`, [...(families.get(`above ${w.lo}`) ?? []), w.hi]);
  }
  for (const list of families.values())
    for (let i = 1; i < list.length; i++)
      for (let j = Math.max(0, i - 4); j < i; j++) siblings.push([list[j]!, list[i]!]);
  const control = input.control.map((e) => ({ relay: at(e.from), device: at(e.to), rank: levels.get(e.to)! }));
  const changeovers = input.changeovers.map(([a, b]) => [at(a), at(b)] as const);
  const returns = ranking.feedback.map((e) => [at(e.from), at(e.to)] as const);

  const pos = new Int32Array(n);
  const cover = new Int32Array((n + 1) * rows), run = new Int32Array((n + 1) * rows);
  const cost = (seq: number[]): number => {
    for (let i = 0; i < n; i++) {
      const c = seq[i]!;
      pos[c] = i;
      for (let r = 0; r < rows; r++) {
        cover[(i + 1) * rows + r] = cover[i * rows + r]! + covers[c * rows + r]!;
        run[(i + 1) * rows + r] = run[i * rows + r]! + runs[c * rows + r]!;
      }
    }
    /** Columns counted in `sum` strictly between positions a and b on a row. */
    const between = (sum: Int32Array, a: number, b: number, r: number) =>
      a === b ? 0 : sum[Math.max(a, b) * rows + r]! - sum[(Math.min(a, b) + 1) * rows + r]!;
    let total = 0;
    for (const w of wires) {
      const a = pos[w.hi]!, b = pos[w.lo]!;
      total += (between(cover, a, b, w.hiRank) + between(cover, a, b, w.loRank)) * (w.hiBus || w.loBus ? 0.1 : 0.3);
      if (!w.hiBus && !w.loBus)
        total += 6 * between(run, a, b, columns[w.lo]!.top === w.hiRank + 1 ? w.hiRank : w.loRank - 1);
    }
    for (let k = 0; k < bars.length; k++) {
      const bar = bars[k]!;
      let lo = pos[bar.column]!, hi = lo;
      for (const t of bar.loads) {
        if (pos[t]! < lo) lo = pos[t]!;
        if (pos[t]! > hi) hi = pos[t]!;
      }
      barLo[k] = lo;
      barHi[k] = hi;
      // Foreign equipment inside a bar's span would read as connected to it.
      total += 60 * (cover[(hi + 1) * rows + bar.rank]! - cover[lo * rows + bar.rank]! - 1);
      for (let j = 0; j < k; j++)
        if (bars[j]!.rank === bar.rank && barLo[j]! <= hi && barHi[j]! >= lo) total += 60;
      for (const t of bar.feeds) total += 14 * between(cover, pos[bar.column]!, pos[t]!, bar.rank);
    }
    for (const l of laterals) {
      const here = pos[l.column]!;
      for (const end of l.ends) {
        total += 25 * between(cover, here, pos[end.column]!, l.rank);
        for (const t of end.loads) if (pos[t]! > here !== pos[end.column]! > here) total += 40;
      }
      // Section A reads before section B when they were declared that way.
      if (l.ends.length === 2 && pos[l.first]! > pos[l.second]!) total += 3;
      if (l.ends.length === 2 && pos[l.ends[0]!.column]! > here === pos[l.ends[1]!.column]! > here) total += 40;
    }
    for (const c of control) {
      if (pos[c.relay]! > pos[c.device]!) total += 30;
      total += 20 * between(cover, pos[c.relay]!, pos[c.device]!, c.rank) + 0.2 * Math.abs(pos[c.relay]! - pos[c.device]!);
    }
    for (const [normal, standby] of changeovers) if (pos[standby]! < pos[normal]!) total += 5;
    for (const [a, b] of returns) total += 0.5 * Math.abs(pos[a]! - pos[b]!);
    for (const [a, b] of siblings) if (pos[a]! > pos[b]!) total += 0.35;
    return total;
  };
  const barLo = new Int32Array(bars.length), barHi = new Int32Array(bars.length);

  // Start from a depth-first walk, which keeps every feeder's equipment together.
  const visited = new Set<number>();
  const branches: Set<number>[] = [];
  const walk = (c: number): number[] => {
    if (visited.has(c)) return [];
    visited.add(c);
    const lows = wires.filter((w) => w.hi === c).map((w) => w.lo);
    const rest = [
      ...laterals.filter((l) => l.column === c || l.ends.some((e) => e.column === c))
        .flatMap((l) => [l.column, ...l.ends.map((e) => e.column)]),
      ...wires.filter((w) => w.lo === c).map((w) => w.hi),
      ...control.flatMap((k) => (k.device === c ? [k.relay] : k.relay === c ? [k.device] : [])),
      ...returns.flatMap(([a, b]) => (a === c ? [b] : b === c ? [a] : [])),
    ];
    const half = lows.length >> 1;
    const result = [...lows.slice(0, half).flatMap(walk), c, ...lows.slice(half).flatMap(walk), ...rest.flatMap(walk)];
    branches.push(new Set(result));
    return result;
  };
  const starts = columns.map((_, c) => c).sort((a, b) =>
    Number(supplies[a]! > 0) - Number(supplies[b]! > 0) || own[a]!.top - own[b]!.top || a - b);
  const initial = starts.flatMap(walk);
  const blocks = [...columns.map((_, c) => new Set([c])), ...branches.filter((b) => b.size > 1 && b.size < n)];

  /** Move single columns, whole branches and reversed stretches while that helps. */
  const improve = (start: number[]) => {
    let sequence = start, best = cost(start), work = 0;
    const consider = (trial: number[]) => {
      work += n * rows;
      const value = cost(trial);
      if (value >= best - 1e-6) return false;
      best = value;
      sequence = trial;
      return true;
    };
    for (let improved = true, pass = 0; improved && pass < 12 && work < SEARCH_BUDGET; pass++) {
      improved = false;
      for (let i = 0; i < n - 1; i++)
        for (let j = i + 2; j <= n && work < SEARCH_BUDGET; j++)
          if (consider([...sequence.slice(0, i), ...sequence.slice(i, j).reverse(), ...sequence.slice(j)])) improved = true;
      for (const block of blocks) {
        if (work > SEARCH_BUDGET) break;
        const moving = sequence.filter((c) => block.has(c));
        const staying = sequence.filter((c) => !block.has(c));
        for (const part of moving.length > 1 ? [moving, [...moving].reverse()] : [moving])
          for (let i = 0; i <= staying.length; i++)
            if (consider([...staying.slice(0, i), ...part, ...staying.slice(i)])) improved = true;
      }
    }
    return { sequence, best };
  };
  // The mirror image escapes orders that are only locally optimal.
  const direct = improve(initial), mirrored = improve([...direct.sequence].reverse());
  const { sequence } = mirrored.best < direct.best - 1e-6 ? mirrored : direct;
  sequence.forEach((c, i) => (pos[c] = i));

  // A bar reaches every tap it can without running over foreign equipment.
  const taps = new Map<string, number[]>();
  const bridges = new Map<string, [string, string]>();
  for (let rank = 0; rank < rows; rank++) {
    const row = sequence.filter((c) => covers[c * rows + rank]);
    let floor = -1;
    for (const bar of bars.filter((b) => b.rank === rank).sort((a, b) => pos[a.column]! - pos[b.column]!)) {
      const i = row.indexOf(bar.column);
      const min = Math.max(floor, i > 0 ? pos[row[i - 1]!]! : -1);
      const max = i + 1 < row.length ? pos[row[i + 1]!]! : n;
      const reached = [...new Set([...bar.loads, ...bar.feeds])].filter((c) => pos[c]! > min && pos[c]! < max);
      taps.set(bar.id, reached);
      floor = Math.max(pos[bar.column]!, ...reached.map((c) => pos[c]!));
    }
    for (const l of input.laterals) {
      if (levels.get(l.id) !== rank || l.ends.length !== 2 || !l.ends.every(isBus)) continue;
      const i = row.indexOf(at(l.id));
      const [a, b] = [...l.ends].sort((x, y) => pos[at(x)]! - pos[at(y)]!) as [string, string];
      const here = pos[at(l.id)]!;
      if (row[i - 1] === at(a) && row[i + 1] === at(b) &&
        taps.get(a)!.every((c) => pos[c]! < here) && taps.get(b)!.every((c) => pos[c]! > here))
        bridges.set(l.id, [a, b]);
    }
  }
  return { columns, columnOf, wires, sequence, taps, splits, bridges };
}

/** Solve column positions: rows never collide, conductors run straight where they can. */
export function placeColumns(
  plan: ColumnPlan,
  input: ColumnInput,
  extent: (id: string) => Extent,
  gap: number,
): number[] {
  const { columns, columnOf, wires, sequence, taps, bridges } = plan;
  const { levels } = input.ranking;
  const x = columns.map(() => 0);
  const before = columns.map(() => [] as { c: number; d: number }[]);
  const after = columns.map(() => [] as { c: number; d: number }[]);
  const rank = new Map(sequence.map((c, i) => [c, i]));
  const separate = (a: number, b: number, d: number) => {
    if (rank.get(a)! >= rank.get(b)!) return;
    before[b]!.push({ c: a, d });
    after[a]!.push({ c: b, d });
  };
  const rows = Math.max(...levels.values()) + 1;
  for (let r = 0; r < rows; r++) {
    const row = sequence
      .filter((c) => columns[c]!.top <= r && columns[c]!.bottom >= r)
      .map((c) => ({ c, id: columns[c]!.members.find((m) => levels.get(m) === r) }));
    for (let i = 1; i < row.length; i++) {
      const a = row[i - 1]!, b = row[i]!;
      const joined = (tie?: string, bar?: string) =>
        tie !== undefined && bar !== undefined && (bridges.get(tie)?.includes(bar) ?? false);
      const size = (id: string | undefined, side: keyof Extent) => (id === undefined ? CONDUCTOR : extent(id)[side]);
      const d = joined(a.id, b.id) ? size(a.id, "right")
        : joined(b.id, a.id) ? size(b.id, "left")
        : size(a.id, "right") + size(b.id, "left") + (a.id === undefined || b.id === undefined ? 10 : gap);
      for (const p of [a.c, ...(taps.get(a.id ?? "") ?? [])])
        for (const q of [b.c, ...(taps.get(b.id ?? "") ?? [])]) separate(p, q, d);
    }
  }
  const lower = (c: number) => before[c]!.reduce((v, p) => Math.max(v, x[p.c]! + p.d), -Infinity);
  const upper = (c: number) => after[c]!.reduce((v, p) => Math.min(v, x[p.c]! - p.d), Infinity);
  for (const c of sequence) x[c] = Math.max(0, lower(c));

  const middle = (list: number[]) =>
    (Math.min(...list.map((c) => x[c]!)) + Math.max(...list.map((c) => x[c]!))) / 2;
  interface Pull { group: number[]; peers: number[]; offset: number; weight: number }
  const port = (from: number, to: number) => {
    const device = columns[to]!.members[0]!;
    const inputs = [...new Set(input.supplies(device).map((id) => columnOf.get(id)!))].sort((a, b) => rank.get(a)! - rank.get(b)!);
    const ports = input.ports(device);
    return ports.length > 1 ? ports[Math.min(inputs.indexOf(from), ports.length - 1)] ?? 0 : 0;
  };
  const pulls = columns.map((column, c) => {
    const lows = wires.filter((w) => w.hi === c), his = wires.filter((w) => w.lo === c);
    const list: Pull[] = [];
    // Branches of one device spread evenly about it instead of piling up on it.
    const sole = (w: Wire) => wires.filter((o) => o.lo === w.lo).length === 1;
    const peersBelow = his.length === 1 && !his[0]!.hiBus
      ? wires.filter((w) => w.hi === his[0]!.hi && sole(w)).map((w) => w.lo) : [];
    const peersAbove = lows.length === 1 && !lows[0]!.loBus
      ? wires.filter((w) => w.lo === lows[0]!.lo && !w.hiBus).map((w) => w.hi) : [];
    const last = column.members[column.members.length - 1]!, first = column.members[0]!;
    if (lows.length) {
      list.push({
        group: lows.map((w) => w.lo), peers: peersAbove, offset: peersAbove.length === 1 ? port(c, lows[0]!.lo) : 0,
        weight: input.isBus(last) || (lows.length === 1 && sole(lows[0]!)) ? 1 : lows[0]!.loBus ? 0.05 : 1,
      });
    }
    if (his.length) {
      const fromBars = his.every((w) => w.hiBus);
      list.push({ group: his.map((w) => w.hi), peers: peersBelow, offset: 0, weight: input.isBus(first) ? (his.length === 1 ? 1 : 0.2) : fromBars ? 0.05 : 1 });
    }
    for (const e of input.control) {
      if (columnOf.get(e.from) === c) list.push({ group: [columnOf.get(e.to)!], peers: [], offset: 0, weight: 1 });
    }
    for (const l of input.laterals)
      if (columnOf.get(l.id) === c && l.ends.length) list.push({ group: l.ends.map((id) => columnOf.get(id)!), peers: [], offset: 0, weight: 1 });
    for (const e of input.ranking.feedback)
      if (!list.length && columnOf.get(e.from) === c) list.push({ group: [columnOf.get(e.to)!], peers: [], offset: 0, weight: 0.05 });
    return list;
  });
  const goal = (c: number, p: Pull) =>
    middle(p.group) + p.offset + (p.peers.length > 1 ? 0.95 * (x[c]! - middle(p.peers)) : 0);
  const wish = (c: number) => {
    const list = pulls[c]!;
    if (!list.length) return x[c]!;
    const total = list.reduce((s, p) => s + p.weight, 0);
    return list.reduce((s, p) => s + p.weight * goal(c, p), 0) / total;
  };
  for (let sweep = 0; sweep < 80; sweep++) {
    let moved = 0;
    for (const c of sweep % 2 ? sequence : [...sequence].reverse()) {
      const target = Math.min(upper(c), Math.max(lower(c), wish(c)));
      moved = Math.max(moved, Math.abs(target - x[c]!));
      x[c] = target;
    }
    if (moved < 0.25) break;
  }
  // Remove the small jog where one supply of a merge nearly meets its terminal.
  for (const c of sequence) {
    const his = wires.filter((w) => w.lo === c && !w.hiBus);
    if (his.length < 2 || his[0]!.loBus) continue;
    const jog = his.map((w) => x[w.hi]! - x[c]! - port(w.hi, c)).sort((a, b) => Math.abs(a) - Math.abs(b))[0]!;
    if (Math.abs(jog) < 26) x[c] = Math.min(upper(c), Math.max(lower(c), x[c]! + jog));
  }
  // A lateral device sits midway between the taps on either side of it.
  for (const [tie] of bridges) {
    const c = columnOf.get(tie)!;
    x[c] = (lower(c) + upper(c)) / 2;
  }
  return x;
}
