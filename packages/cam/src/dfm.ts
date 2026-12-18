/**
 * Electrical clearance / DFM check for isolation milling. Two copper islands closer than the
 * isolation tool's cut width cannot be separated: the offset contours of both islands merge, the
 * tool goes around them as one shape and the copper between them stays (a short). This compares
 * the gap between every pair of neighbouring copper islands with the tool diameter and reports
 * structured findings (gap, location, the two islands) sorted from tightest to widest.
 *
 * Copper polygons are expected to be disjoint (as produced by gerberToPolygons, which unions).
 * Segments are bucketed in a uniform grid sized to the search distance, so only nearby segment
 * pairs of different islands are measured.
 */
import type { Point2 } from "@fab-mill/protocol";
import type { Polygon } from "./geometry";

export interface ClearanceFinding {
  /** Copper-to-copper gap, mm. */
  gap: number;
  /** Midpoint of the closest approach (work coordinates). */
  at: Point2;
  /** Closest points on the two islands. */
  a: Point2;
  b: Point2;
  /** Indices of the two copper islands in the input. */
  islands: [number, number];
  /** error: narrower than the tool (not isolated); warning: within the margin above it. */
  severity: "error" | "warning";
}

export interface ClearanceReport {
  toolDiameter: number;
  /** Gaps below this are errors (= tool diameter). */
  errorBelow: number;
  /** Gaps below this (and not errors) are warnings. */
  warnBelow: number;
  /** Smallest copper-to-copper gap found within the search distance, mm (null: none nearby). */
  minClearance: number | null;
  /** Island pairs closer than the tool diameter. */
  violations: number;
  /** Island pairs in the warning band. */
  marginal: number;
  /** Tightest findings first (capped at `maxFindings`). */
  findings: ClearanceFinding[];
  /** Gap histogram of island pairs within the search distance (upper bounds in mm → count). */
  histogram: Array<{ below: number; count: number }>;
  islands: number;
  runtimeMs: number;
}

export interface ClearanceOptions {
  toolDiameter: number;
  /** Warning band above the tool diameter, as a factor (default 1.25 → gaps < 1.25 × d warn). */
  warnFactor?: number;
  /** Ignore islands entirely outside the board (when given). */
  board?: readonly Polygon[];
  maxFindings?: number;
}

interface Seg {
  ax: number;
  ay: number;
  bx: number;
  by: number;
  island: number;
}

export function checkClearances(copper: readonly Polygon[], opts: ClearanceOptions): ClearanceReport {
  const t0 = performance.now();
  const d = opts.toolDiameter;
  const warnBelow = d * (opts.warnFactor ?? 1.25);
  const search = warnBelow;
  const cell = Math.max(search, 0.05);
  const maxFindings = opts.maxFindings ?? 500;

  const segs: Seg[] = [];
  copper.forEach((poly, island) => {
    for (const ring of [poly.outer, ...poly.holes]) {
      for (let i = 0; i < ring.length; i++) {
        const p = ring[i]!;
        const q = ring[(i + 1) % ring.length]!;
        if (p.x === q.x && p.y === q.y) continue;
        segs.push({ ax: p.x, ay: p.y, bx: q.x, by: q.y, island });
      }
    }
  });

  const grid = new Map<string, number[]>();
  segs.forEach((s, idx) => {
    const x0 = Math.floor(Math.min(s.ax, s.bx) / cell);
    const x1 = Math.floor(Math.max(s.ax, s.bx) / cell);
    const y0 = Math.floor(Math.min(s.ay, s.by) / cell);
    const y1 = Math.floor(Math.max(s.ay, s.by) / cell);
    for (let gx = x0; gx <= x1; gx++) {
      for (let gy = y0; gy <= y1; gy++) {
        const k = `${gx},${gy}`;
        const list = grid.get(k);
        if (list) list.push(idx);
        else grid.set(k, [idx]);
      }
    }
  });

  // Best (smallest) gap per island pair.
  const best = new Map<string, { gap: number; a: Point2; b: Point2; i: number; j: number }>();
  const neighbours: Array<[number, number]> = [
    [0, 0],
    [1, 0],
    [0, 1],
    [1, 1],
    [1, -1],
  ];
  for (const [key, list] of grid) {
    const [gx, gy] = key.split(",").map(Number) as [number, number];
    for (const [ox, oy] of neighbours) {
      const other = ox === 0 && oy === 0 ? list : grid.get(`${gx + ox},${gy + oy}`);
      if (!other) continue;
      for (let ii = 0; ii < list.length; ii++) {
        const s = segs[list[ii]!]!;
        for (let jj = ox === 0 && oy === 0 ? ii + 1 : 0; jj < other.length; jj++) {
          const t = segs[other[jj]!]!;
          if (s.island === t.island) continue;
          // Cheap bbox rejection.
          if (
            Math.min(s.ax, s.bx) - Math.max(t.ax, t.bx) > search ||
            Math.min(t.ax, t.bx) - Math.max(s.ax, s.bx) > search ||
            Math.min(s.ay, s.by) - Math.max(t.ay, t.by) > search ||
            Math.min(t.ay, t.by) - Math.max(s.ay, s.by) > search
          )
            continue;
          const r = segSegClosest(s, t);
          if (r.dist >= search) continue;
          const i = Math.min(s.island, t.island);
          const j = Math.max(s.island, t.island);
          const pk = `${i}:${j}`;
          const cur = best.get(pk);
          if (!cur || r.dist < cur.gap) {
            const swap = s.island !== i;
            best.set(pk, { gap: r.dist, a: swap ? r.q : r.p, b: swap ? r.p : r.q, i, j });
          }
        }
      }
    }
  }

  const inside = opts.board && opts.board.length > 0 ? boardTester(opts.board) : null;
  const all = [...best.values()]
    .filter((f) => !inside || inside(mid(f.a, f.b)))
    .sort((x, y) => x.gap - y.gap);
  const r4 = (n: number) => Math.round(n * 1e4) / 1e4;
  const findings: ClearanceFinding[] = all.slice(0, maxFindings).map((f) => ({
    gap: r4(f.gap),
    at: { x: r4((f.a.x + f.b.x) / 2), y: r4((f.a.y + f.b.y) / 2) },
    a: { x: r4(f.a.x), y: r4(f.a.y) },
    b: { x: r4(f.b.x), y: r4(f.b.y) },
    islands: [f.i, f.j],
    severity: f.gap < d ? "error" : "warning",
  }));
  const edges = [0.05, 0.1, 0.15, 0.2, 0.25, 0.3, 0.4, 0.5].filter((e) => e <= search + 1e-9 || e === 0.05);
  const histogram = edges.map((below, k) => ({
    below,
    count: all.filter((f) => f.gap < below && (k === 0 || f.gap >= edges[k - 1]!)).length,
  }));
  return {
    toolDiameter: d,
    errorBelow: d,
    warnBelow: r4(warnBelow),
    minClearance: all.length ? r4(all[0]!.gap) : null,
    violations: all.filter((f) => f.gap < d).length,
    marginal: all.filter((f) => f.gap >= d && f.gap < warnBelow).length,
    findings,
    histogram,
    islands: copper.length,
    runtimeMs: Math.round(performance.now() - t0),
  };
}

const mid = (a: Point2, b: Point2): Point2 => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

function boardTester(board: readonly Polygon[]): (p: Point2) => boolean {
  const inRing = (ring: readonly Point2[], p: Point2) => {
    let c = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const a = ring[i]!;
      const b = ring[j]!;
      if (a.y > p.y !== b.y > p.y && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) c = !c;
    }
    return c;
  };
  return (p) => board.some((poly) => inRing(poly.outer, p) && !poly.holes.some((h) => inRing(h, p)));
}

/** Closest points between two segments. */
export function segSegClosest(
  s: { ax: number; ay: number; bx: number; by: number },
  t: { ax: number; ay: number; bx: number; by: number },
): { dist: number; p: Point2; q: Point2 } {
  const cands: Array<{ p: Point2; q: Point2 }> = [
    { p: { x: s.ax, y: s.ay }, q: closestOnSeg(s.ax, s.ay, t) },
    { p: { x: s.bx, y: s.by }, q: closestOnSeg(s.bx, s.by, t) },
    { p: closestOnSeg(t.ax, t.ay, s), q: { x: t.ax, y: t.ay } },
    { p: closestOnSeg(t.bx, t.by, s), q: { x: t.bx, y: t.by } },
  ];
  let best = cands[0]!;
  let bd = Infinity;
  for (const c of cands) {
    const dd = Math.hypot(c.p.x - c.q.x, c.p.y - c.q.y);
    if (dd < bd) {
      bd = dd;
      best = c;
    }
  }
  return { dist: bd, ...best };
}

function closestOnSeg(px: number, py: number, s: { ax: number; ay: number; bx: number; by: number }): Point2 {
  const dx = s.bx - s.ax;
  const dy = s.by - s.ay;
  const l2 = dx * dx + dy * dy;
  const t = l2 > 0 ? Math.max(0, Math.min(1, ((px - s.ax) * dx + (py - s.ay) * dy) / l2)) : 0;
  return { x: s.ax + t * dx, y: s.ay + t * dy };
}
