/**
 * Drill planning and the drill part of the tool plan.
 *
 * Holes and G85 slots are grouped by diameter. Machine tool numbers are T2 for the first size,
 * then T4, T5, ... (T1 is the isolation tool and T3 the outline end mill). When the machine's ATC
 * rack has fewer free slots than there are drill sizes, compatible sizes are consolidated: the two
 * neighbouring sizes with the smallest relative gap are merged and drilled with the larger bit,
 * as long as no hole grows by more than `maxOversize`. Sizes that still do not fit get a manual
 * tool change (tool numbers past the rack, flagged MANUAL in the program header) instead of an
 * ATC alarm. Each group is ordered nearest-neighbour from the previous group's last point.
 */
import type { Point2 } from "@fab-mill/protocol";
import type { ExcellonFile } from "./excellon";
import { orderPoints } from "./path-order";

export interface DrillSlot {
  a: Point2;
  b: Point2;
}

export interface DrillSource {
  /** Excellon tool number in the (merged) drill data. */
  tool: number;
  diameter: number;
  plated?: boolean;
  file?: string;
  holes: number;
  slots: number;
}

export interface DrillGroup {
  /** Machine tool number (2, 4, 5, ...; past the rack for manual tools). */
  tool: number;
  /** Excellon tool number of the first source size (kept for compatibility). */
  sourceTool: number;
  /** Bit diameter actually used. */
  diameter: number;
  holes: Point2[];
  /** G85 slots milled with this bit, start → end. */
  slots: DrillSlot[];
  /** Plating of each hole (parallel to `holes`); undefined when the source did not say. */
  holePlated: (boolean | undefined)[];
  /** Source sizes drilled with this bit (more than one when consolidated). */
  sources: DrillSource[];
  /** How the tool gets into the spindle. */
  change: "atc" | "manual";
  /** Largest oversize (bit − nominal) among the sources, mm. */
  oversize: number;
}

export interface DrillPlanOptions {
  /** ATC rack size; omit for an unlimited rack (no consolidation). */
  toolSlots?: number;
  /** Tool numbers already taken by other operations (default [1, 3]). */
  reserved?: readonly number[];
  /** Largest allowed oversize when consolidating two sizes, mm (default 0.2). */
  maxOversize?: number;
  /** Sizes closer than this are always one tool, mm (default 0.001). */
  sameSize?: number;
}

/** Machine tool number for the i-th drill size (unlimited rack). */
export function drillToolNumber(index: number): number {
  return index === 0 ? 2 : index + 3;
}

interface SizeBucket {
  diameter: number;
  sources: DrillSource[];
  holes: Point2[];
  slots: DrillSlot[];
}

/**
 * Group holes (and slots) by size, consolidate for the rack, assign tool numbers and order each
 * group nearest-neighbour starting from `start`. Coordinates are translated by (-dx, -dy).
 */
export function planDrills(
  drill: ExcellonFile,
  dx: number,
  dy: number,
  start: Point2 = { x: 0, y: 0 },
  opts: DrillPlanOptions = {},
): DrillGroup[] {
  const same = opts.sameSize ?? 0.001;
  const maxOversize = opts.maxOversize ?? 0.2;
  const used = drill.tools
    .filter((t) => drill.holes.some((h) => h.tool === t.number) || drill.slots.some((s) => s.tool === t.number))
    .sort((a, b) => a.diameterMm - b.diameterMm || a.number - b.number);

  let buckets: SizeBucket[] = [];
  for (const t of used) {
    const holes = drill.holes.filter((h) => h.tool === t.number).map((h) => ({ x: h.x - dx, y: h.y - dy }));
    const slots = drill.slots
      .filter((s) => s.tool === t.number)
      .map((s) => ({ a: { x: s.x1 - dx, y: s.y1 - dy }, b: { x: s.x2 - dx, y: s.y2 - dy } }));
    const src: DrillSource = {
      tool: t.number,
      diameter: t.diameterMm,
      ...(t.plated !== undefined ? { plated: t.plated } : {}),
      ...(t.source ? { file: t.source } : {}),
      holes: holes.length,
      slots: slots.length,
    };
    const last = buckets.at(-1);
    if (last && Math.abs(last.diameter - t.diameterMm) <= same) {
      last.sources.push(src);
      last.holes.push(...holes);
      last.slots.push(...slots);
    } else buckets.push({ diameter: t.diameterMm, sources: [src], holes, slots });
  }

  // Tool numbers the rack can hold for drills.
  const reserved = new Set(opts.reserved ?? [1, 3]);
  const rackNumbers: number[] = [];
  const limit = opts.toolSlots ?? Infinity;
  for (let n = 1; rackNumbers.length < buckets.length && n <= Math.min(limit, 999); n++) {
    if (!reserved.has(n)) rackNumbers.push(n);
  }

  // Consolidate neighbouring sizes while there are more sizes than rack slots.
  while (buckets.length > rackNumbers.length) {
    let best = -1;
    let bestRel = Infinity;
    for (let i = 0; i + 1 < buckets.length; i++) {
      const lo = buckets[i]!;
      const hi = buckets[i + 1]!;
      const minSrc = Math.min(...lo.sources.map((s) => s.diameter));
      if (hi.diameter - minSrc > maxOversize + 1e-9) continue;
      const rel = (hi.diameter - lo.diameter) / hi.diameter;
      if (rel < bestRel) {
        bestRel = rel;
        best = i;
      }
    }
    if (best < 0) break;
    const lo = buckets[best]!;
    const hi = buckets[best + 1]!;
    buckets.splice(best, 2, {
      diameter: hi.diameter,
      sources: [...lo.sources, ...hi.sources],
      holes: [...lo.holes, ...hi.holes],
      slots: [...lo.slots, ...hi.slots],
    });
  }

  // Whatever still does not fit becomes a manual tool change: the sizes with the fewest features.
  const manual = new Set<SizeBucket>();
  if (buckets.length > rackNumbers.length) {
    const byUse = [...buckets].sort((a, b) => a.holes.length + a.slots.length - (b.holes.length + b.slots.length));
    for (const b of byUse.slice(0, buckets.length - rackNumbers.length)) manual.add(b);
  }
  const atcBuckets = buckets.filter((b) => !manual.has(b));
  const manualBuckets = buckets.filter((b) => manual.has(b));
  const firstManual = Math.max(Number.isFinite(limit) ? limit : 0, ...reserved, ...rackNumbers) + 1;

  const groups: DrillGroup[] = [];
  let at = start;
  const plating = new Map<string, boolean | undefined>();
  const key = (p: Point2) => `${p.x.toFixed(4)},${p.y.toFixed(4)}`;
  for (const t of used) {
    for (const h of drill.holes) if (h.tool === t.number) plating.set(key({ x: h.x - dx, y: h.y - dy }), t.plated);
  }
  const emit = (b: SizeBucket, tool: number, change: DrillGroup["change"]) => {
    const holes = orderPoints(b.holes, at);
    if (holes.length) at = holes[holes.length - 1]!;
    const slots = orderSlots(b.slots, at);
    if (slots.length) at = slots[slots.length - 1]!.b;
    groups.push({
      tool,
      sourceTool: b.sources[0]!.tool,
      diameter: b.diameter,
      holes,
      slots,
      holePlated: holes.map((h) => plating.get(key(h))),
      sources: b.sources,
      change,
      oversize: Math.max(0, ...b.sources.map((s) => round4(b.diameter - s.diameter))),
    });
  };
  atcBuckets.forEach((b, i) => emit(b, rackNumbers[i]!, "atc"));
  manualBuckets.forEach((b, i) => emit(b, firstManual + i, "manual"));
  return groups;
}

/** Nearest-neighbour order of slots; each slot may be cut from either end. */
function orderSlots(slots: readonly DrillSlot[], start: Point2): DrillSlot[] {
  const left = [...slots];
  const out: DrillSlot[] = [];
  let at = start;
  while (left.length) {
    let bi = 0;
    let flip = false;
    let bd = Infinity;
    left.forEach((s, i) => {
      const da = Math.hypot(s.a.x - at.x, s.a.y - at.y);
      const db = Math.hypot(s.b.x - at.x, s.b.y - at.y);
      if (da < bd) [bd, bi, flip] = [da, i, false];
      if (db < bd) [bd, bi, flip] = [db, i, true];
    });
    const s = left.splice(bi, 1)[0]!;
    const o = flip ? { a: s.b, b: s.a } : s;
    out.push(o);
    at = o.b;
  }
  return out;
}

const round4 = (n: number) => Math.round(n * 1e4) / 1e4;
