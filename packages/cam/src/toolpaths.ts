/**
 * Toolpath geometry for PCB milling: isolation passes around copper, the board cutout (outline
 * offset outward by the tool radius), and tab intervals along cutout loops. Pure geometry; no
 * G-code here.
 */
import type { Path, Point2 } from "@fab-mill/protocol";
import {
  clipPolylines,
  insideTester,
  offsetPolygons,
  polylineLength,
  ringArea,
  type Polygon,
  type Ring,
} from "./geometry";
import { orderPaths } from "./path-order";

export interface IsolationParams {
  toolDiameter: number;
  passes: number;
  /** Fraction of the tool diameter that consecutive passes overlap (0..1). */
  overlap: number;
  tolerance: number;
}

export interface Toolpaths {
  paths: Path[];
  lengthMm: number;
}

/** Total cutting length of paths (closed paths include the closing segment). */
export function pathsLength(paths: readonly Path[]): number {
  return paths.reduce((sum, p) => sum + polylineLength(p.points, p.closed), 0);
}

/**
 * Isolation passes: pass k is the copper offset outward by r + k * D * (1 - overlap); every outer
 * and hole ring of the result is a closed loop. If `clip` is given (the board grown by the tool
 * radius), loops entirely inside it are kept closed; loops crossing it are cut into open pieces
 * and only the inside pieces are kept, so the tool never leaves the board area.
 */
export function isolationToolpaths(
  copper: readonly Polygon[],
  params: IsolationParams,
  clip?: readonly Polygon[],
  start: Point2 = { x: 0, y: 0 },
): Toolpaths {
  const r = params.toolDiameter / 2;
  const step = params.toolDiameter * (1 - params.overlap);
  const raw: Path[] = [];
  const inside = clip ? insideTester(clip) : null;
  const crossing: Ring[] = [];
  for (let k = 0; k < Math.max(1, params.passes); k++) {
    const offset = offsetPolygons(copper, r + k * step, params.tolerance);
    for (const poly of offset) {
      for (const ring of [poly.outer, ...poly.holes]) {
        if (ring.length < 3) continue;
        if (!inside || ring.every(inside)) raw.push({ points: ring, closed: true });
        else crossing.push(ring);
      }
    }
  }
  if (clip && crossing.length > 0) {
    const pieces = clipPolylines(
      crossing.map((ring) => [...ring, ring[0]!]),
      clip,
    );
    for (const piece of pieces) if (piece.length >= 2) raw.push({ points: piece, closed: false });
  }
  const paths = orderPaths(raw, start);
  return { paths, lengthMm: pathsLength(paths) };
}

/**
 * Cutout loops: the board offset outward by the tool radius (outer grows, cutouts shrink).
 * Outer loops run clockwise and cutout loops counter-clockwise (climb milling with an M3 spindle).
 * Cutouts are cut before the outer loop so the board is still held while they are milled.
 */
export function cutoutToolpaths(
  board: readonly Polygon[],
  toolDiameter: number,
  tolerance: number,
  start: Point2 = { x: 0, y: 0 },
): Toolpaths {
  const grown = offsetPolygons(board, toolDiameter / 2, tolerance);
  const inner: Path[] = [];
  const outer: Path[] = [];
  for (const poly of grown) {
    outer.push({ points: withOrientation(poly.outer, false), closed: true });
    for (const h of poly.holes) inner.push({ points: withOrientation(h, true), closed: true });
  }
  const orderedInner = orderPaths(inner, start);
  const last = orderedInner[orderedInner.length - 1]?.points[0] ?? start;
  const paths = [...orderedInner, ...orderPaths(outer, last)];
  return { paths, lengthMm: pathsLength(paths) };
}

function withOrientation(ring: Ring, ccw: boolean): Ring {
  return ringArea(ring) > 0 === ccw ? ring : ring.slice().reverse();
}

/**
 * Tab intervals [start, end] measured as distance along a closed loop from its first point.
 * Tabs are evenly spaced, centred at (i + 0.5) * L / count. Each interval is `width + toolDiameter`
 * long so the material left standing is `width` wide. Returns [] when the loop is too short.
 */
export function tabIntervals(
  loopLength: number,
  count: number,
  width: number,
  toolDiameter: number,
): [number, number][] {
  if (count <= 0) return [];
  const span = width + toolDiameter;
  if (loopLength < count * span * 2) return [];
  const out: [number, number][] = [];
  for (let i = 0; i < count; i++) {
    const c = ((i + 0.5) * loopLength) / count;
    out.push([c - span / 2, c + span / 2]);
  }
  return out;
}

/** A 3D move target produced by walking a loop with tabs. */
export interface Move3 {
  x: number;
  y: number;
  z: number;
}

/**
 * Walk a closed loop at depth `z`, raising to `tabZ` over the tab intervals. Returns the feed
 * moves after the start point (vertical Z changes at tab boundaries are separate moves).
 */
export function walkLoopWithTabs(
  points: readonly Point2[],
  z: number,
  tabZ: number | null,
  intervals: readonly [number, number][],
): Move3[] {
  const loop = [...points, points[0]!];
  const zAt = (s: number): number =>
    tabZ !== null && tabZ > z && intervals.some(([a, b]) => s > a && s < b) ? tabZ : z;
  const cuts = intervals.flatMap(([a, b]) => [a, b]).sort((p, q) => p - q);
  const out: Move3[] = [];
  let s0 = 0;
  let currentZ = z;
  for (let i = 1; i < loop.length; i++) {
    const p = loop[i - 1]!;
    const q = loop[i]!;
    const len = Math.hypot(q.x - p.x, q.y - p.y);
    const s1 = s0 + len;
    const marks = [s0, ...cuts.filter((c) => c > s0 && c < s1), s1];
    for (let m = 1; m < marks.length; m++) {
      const a = marks[m - 1]!;
      const b = marks[m]!;
      const wantZ = zAt((a + b) / 2);
      const t = len > 0 ? (a - s0) / len : 0;
      const start = { x: p.x + (q.x - p.x) * t, y: p.y + (q.y - p.y) * t };
      if (wantZ !== currentZ) {
        out.push({ ...start, z: wantZ });
        currentZ = wantZ;
      }
      const tb = len > 0 ? (b - s0) / len : 1;
      out.push({ x: p.x + (q.x - p.x) * tb, y: p.y + (q.y - p.y) * tb, z: currentZ });
    }
    s0 = s1;
  }
  return out;
}
