/**
 * Thin wrapper around clipper-lib. Everything outside this module works in millimetres with plain
 * `Point2` rings; Clipper wants integer coordinates, so we scale by SCALE (10 nm resolution) at the
 * boundary and keep the integer paths private to this file.
 */
import ClipperLib from "clipper-lib";
import type { Point2 } from "@fab-mill/protocol";

/** A closed ring of points (the first point is not repeated at the end). */
export type Ring = Point2[];
/** A filled area: outer ring (counter-clockwise, Y up) with zero or more holes (clockwise). */
export interface Polygon {
  outer: Ring;
  holes: Ring[];
}
export interface Bounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

/** Integer units per millimetre. */
export const SCALE = 1e5;

/** Opaque integer path set produced and consumed by the helpers below. */
export type IntPaths = ClipperLib.Paths;

const NON_ZERO = ClipperLib.PolyFillType.pftNonZero;

export function toIntPath(ring: readonly Point2[]): ClipperLib.Path {
  return ring.map((p) => ({ X: Math.round(p.x * SCALE), Y: Math.round(p.y * SCALE) }));
}

export function fromIntPath(path: ClipperLib.Path): Point2[] {
  return path.map((p) => ({ x: p.X / SCALE, y: p.Y / SCALE }));
}

/** Integer paths for polygons with holes, outers forced positive and holes negative. */
export function polygonsToIntPaths(polys: readonly Polygon[]): IntPaths {
  const out: IntPaths = [];
  for (const poly of polys) {
    out.push(oriented(toIntPath(poly.outer), true));
    for (const hole of poly.holes) out.push(oriented(toIntPath(hole), false));
  }
  return out;
}

/** Closed rings (each filled on its own) to integer paths with positive orientation. */
export function ringsToIntPaths(rings: readonly Ring[]): IntPaths {
  return rings.filter((r) => r.length >= 3).map((r) => oriented(toIntPath(r), true));
}

function oriented(path: ClipperLib.Path, positive: boolean): ClipperLib.Path {
  if (ClipperLib.Clipper.Orientation(path) !== positive) path.reverse();
  return path;
}

function execute(
  type: ClipperLib.ClipType,
  subject: IntPaths,
  clip: IntPaths,
): ClipperLib.PolyTree {
  const c = new ClipperLib.Clipper();
  c.AddPaths(subject, ClipperLib.PolyType.ptSubject, true);
  if (clip.length > 0) c.AddPaths(clip, ClipperLib.PolyType.ptClip, true);
  const tree = new ClipperLib.PolyTree();
  c.Execute(type, tree, NON_ZERO, NON_ZERO);
  return tree;
}

/** Union (non-zero fill) of integer paths, returned as flat integer paths. */
export function unionInt(paths: IntPaths): IntPaths {
  if (paths.length === 0) return [];
  return ClipperLib.Clipper.PolyTreeToPaths(execute(ClipperLib.ClipType.ctUnion, paths, []));
}

/** `subject` minus `clip` (both non-zero), as flat integer paths. */
export function differenceInt(subject: IntPaths, clip: IntPaths): IntPaths {
  if (subject.length === 0 || clip.length === 0) return subject;
  const tree = execute(ClipperLib.ClipType.ctDifference, subject, clip);
  return ClipperLib.Clipper.PolyTreeToPaths(tree);
}

/** Union of integer paths, returned as polygons with holes in mm. */
export function intPathsToPolygons(paths: IntPaths): Polygon[] {
  if (paths.length === 0) return [];
  return polyTreeToPolygons(execute(ClipperLib.ClipType.ctUnion, paths, []));
}

function polyTreeToPolygons(tree: ClipperLib.PolyNode): Polygon[] {
  const out: Polygon[] = [];
  const visitOuter = (node: ClipperLib.PolyNode): void => {
    const poly: Polygon = { outer: fromIntPath(node.Contour()), holes: [] };
    for (const hole of node.Childs()) {
      poly.holes.push(fromIntPath(hole.Contour()));
      for (const island of hole.Childs()) visitOuter(island);
    }
    out.push(poly);
  };
  for (const child of tree.Childs()) visitOuter(child);
  return out;
}

/** Union of polygons (non-zero). */
export function unionPolygons(polys: readonly Polygon[]): Polygon[] {
  return intPathsToPolygons(polygonsToIntPaths(polys));
}

/** Even-odd fill of loose rings: nested rings become holes, islands inside holes become outers. */
export function ringsEvenOdd(rings: readonly Ring[]): Polygon[] {
  const c = new ClipperLib.Clipper();
  c.AddPaths(ringsToIntPaths(rings), ClipperLib.PolyType.ptSubject, true);
  const tree = new ClipperLib.PolyTree();
  const eo = ClipperLib.PolyFillType.pftEvenOdd;
  c.Execute(ClipperLib.ClipType.ctUnion, tree, eo, eo);
  return polyTreeToPolygons(tree);
}

/** Offset polygons (positive = grow) with round joins. `tolerance` is the arc chord error in mm. */
export function offsetPolygons(
  polys: readonly Polygon[],
  delta: number,
  tolerance = 0.01,
): Polygon[] {
  const co = new ClipperLib.ClipperOffset(2, tolerance * SCALE);
  co.AddPaths(
    polygonsToIntPaths(polys),
    ClipperLib.JoinType.jtRound,
    ClipperLib.EndType.etClosedPolygon,
  );
  const tree = new ClipperLib.PolyTree();
  co.Execute(tree, delta * SCALE);
  return polyTreeToPolygons(tree);
}

/** Round-capped, round-joined buffers of open polylines (circular aperture strokes). */
export function bufferPolylines(
  lines: readonly Point2[][],
  radius: number,
  tolerance = 0.01,
): IntPaths {
  if (radius <= 0 || lines.length === 0) return [];
  const co = new ClipperLib.ClipperOffset(2, tolerance * SCALE);
  for (const line of lines) {
    co.AddPath(
      dedupe(toIntPath(line)),
      ClipperLib.JoinType.jtRound,
      ClipperLib.EndType.etOpenRound,
    );
  }
  const out: IntPaths = [];
  co.Execute(out, radius * SCALE);
  return out;
}

/** Minkowski sum of a closed pattern (aperture outline at the origin) swept along an open polyline. */
export function sweepPattern(pattern: Ring, line: readonly Point2[]): IntPaths {
  const pat = oriented(toIntPath(pattern), true);
  const path = dedupe(toIntPath(line));
  if (path.length < 2) {
    const p = path[0];
    return p ? [pat.map((q) => ({ X: q.X + p.X, Y: q.Y + p.Y }))] : [];
  }
  return ClipperLib.Clipper.MinkowskiSum(pat, path, false);
}

function dedupe(path: ClipperLib.Path): ClipperLib.Path {
  const out: ClipperLib.Path = [];
  for (const p of path) {
    const last = out[out.length - 1];
    if (!last || last.X !== p.X || last.Y !== p.Y) out.push(p);
  }
  return out;
}

/** The positively oriented (outer) paths of an integer path set, in mm. */
export function outerRings(paths: IntPaths): Ring[] {
  return paths.filter((p) => ClipperLib.Clipper.Orientation(p)).map(fromIntPath);
}

/** Translate integer paths by an offset in mm. */
export function translateInt(paths: IntPaths, dx: number, dy: number): IntPaths {
  const ix = Math.round(dx * SCALE);
  const iy = Math.round(dy * SCALE);
  return paths.map((path) => path.map((p) => ({ X: p.X + ix, Y: p.Y + iy })));
}

/**
 * Intersect open polylines with filled polygons. Returns the inside pieces as open polylines.
 * Used to keep isolation passes within the (expanded) board outline.
 */
export function clipPolylines(lines: readonly Point2[][], clip: readonly Polygon[]): Point2[][] {
  if (lines.length === 0) return [];
  const c = new ClipperLib.Clipper();
  for (const line of lines) c.AddPath(toIntPath(line), ClipperLib.PolyType.ptSubject, false);
  c.AddPaths(polygonsToIntPaths(clip), ClipperLib.PolyType.ptClip, true);
  const tree = new ClipperLib.PolyTree();
  c.Execute(ClipperLib.ClipType.ctIntersection, tree, NON_ZERO, NON_ZERO);
  return ClipperLib.Clipper.OpenPathsFromPolyTree(tree).map(fromIntPath);
}

/** Build a point-in-area test for polygons with holes (boundary counts as inside). */
export function insideTester(polys: readonly Polygon[]): (p: Point2) => boolean {
  const prepared = polys.map((poly) => ({
    outer: toIntPath(poly.outer),
    holes: poly.holes.map(toIntPath),
  }));
  return (p: Point2): boolean => {
    const ip = { X: Math.round(p.x * SCALE), Y: Math.round(p.y * SCALE) };
    for (const poly of prepared) {
      if (ClipperLib.Clipper.PointInPolygon(ip, poly.outer) === 0) continue;
      if (!poly.holes.some((h) => ClipperLib.Clipper.PointInPolygon(ip, h) === 1)) return true;
    }
    return false;
  };
}

// ---- plain mm helpers ----

/** Signed area (positive = counter-clockwise with Y up). */
export function ringArea(ring: readonly Point2[]): number {
  let a = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const p = ring[i]!;
    const q = ring[j]!;
    a += (q.x - p.x) * (q.y + p.y);
  }
  return a / 2;
}

export function polylineLength(points: readonly Point2[], closed = false): number {
  let len = 0;
  for (let i = 1; i < points.length; i++) len += dist(points[i - 1]!, points[i]!);
  if (closed && points.length > 1) len += dist(points[points.length - 1]!, points[0]!);
  return len;
}

export function dist(a: Point2, b: Point2): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

export function boundsOf(points: Iterable<Point2>): Bounds | null {
  let b: Bounds | null = null;
  for (const p of points) {
    if (!b) b = { minX: p.x, minY: p.y, maxX: p.x, maxY: p.y };
    else {
      if (p.x < b.minX) b.minX = p.x;
      if (p.y < b.minY) b.minY = p.y;
      if (p.x > b.maxX) b.maxX = p.x;
      if (p.y > b.maxY) b.maxY = p.y;
    }
  }
  return b;
}

export function polygonsBounds(polys: readonly Polygon[]): Bounds | null {
  return boundsOf(polys.flatMap((p) => p.outer));
}

export function translatePolygons(polys: readonly Polygon[], dx: number, dy: number): Polygon[] {
  const t = (r: Ring): Ring => r.map((p) => ({ x: p.x + dx, y: p.y + dy }));
  return polys.map((p) => ({ outer: t(p.outer), holes: p.holes.map(t) }));
}

/** Number of segments for a full circle of radius r with the given chord error. */
export function circleSegments(r: number, tolerance: number): number {
  if (r <= tolerance) return 8;
  const n = Math.ceil(Math.PI / Math.acos(1 - tolerance / r));
  return Math.max(8, Math.min(720, n));
}

/**
 * Polygon approximating a circle. Vertices sit slightly outside the circle (midway between the
 * inscribed and circumscribed polygons) so the area error is split rather than always undersized.
 */
export function circleRing(cx: number, cy: number, r: number, tolerance: number): Ring {
  const n = circleSegments(r, tolerance);
  const rv = (r * (1 + 1 / Math.cos(Math.PI / n))) / 2;
  const out: Ring = [];
  for (let i = 0; i < n; i++) {
    const a = (2 * Math.PI * i) / n;
    out.push({ x: cx + rv * Math.cos(a), y: cy + rv * Math.sin(a) });
  }
  return out;
}

/**
 * Points along an arc from `from` to `to` around `center` (excluding `from`, including `to`).
 * Equal endpoints mean a full circle.
 */
export function flattenArc(
  from: Point2,
  to: Point2,
  center: Point2,
  clockwise: boolean,
  tolerance: number,
): Point2[] {
  const r0 = dist(from, center);
  const r1 = dist(to, center);
  const a0 = Math.atan2(from.y - center.y, from.x - center.x);
  let a1 = Math.atan2(to.y - center.y, to.x - center.x);
  let sweep = a1 - a0;
  const full = Math.abs(from.x - to.x) < 1e-9 && Math.abs(from.y - to.y) < 1e-9;
  if (clockwise) {
    if (sweep >= 0) sweep -= 2 * Math.PI;
    if (full) sweep = -2 * Math.PI;
  } else {
    if (sweep <= 0) sweep += 2 * Math.PI;
    if (full) sweep = 2 * Math.PI;
  }
  a1 = a0 + sweep;
  const r = Math.max(r0, r1);
  const n = Math.max(
    1,
    Math.ceil((Math.abs(sweep) / (2 * Math.PI)) * circleSegments(r, tolerance)),
  );
  const out: Point2[] = [];
  for (let i = 1; i < n; i++) {
    const t = i / n;
    const a = a0 + sweep * t;
    const rr = r0 + (r1 - r0) * t;
    out.push({ x: center.x + rr * Math.cos(a), y: center.y + rr * Math.sin(a) });
  }
  out.push({ x: to.x, y: to.y });
  return out;
}

/** Rotate a point about the origin by `deg` degrees counter-clockwise. */
export function rotatePoint(p: Point2, deg: number): Point2 {
  if (deg === 0) return p;
  const a = (deg * Math.PI) / 180;
  const c = Math.cos(a);
  const s = Math.sin(a);
  return { x: p.x * c - p.y * s, y: p.x * s + p.y * c };
}
