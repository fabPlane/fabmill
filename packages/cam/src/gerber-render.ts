/**
 * Renders a parsed Gerber layer to filled polygons: dark objects are unioned, clear objects are
 * subtracted, in the order polarity changes. Circular strokes become round-capped buffers, other
 * apertures are swept with a Minkowski sum, flashes stamp the aperture geometry and regions are
 * normalised to positive orientation first (exported copper pours use keyhole contours).
 */
import type { Point2 } from "@fab-mill/protocol";
import type { MacroPrimitive } from "./aperture-macro";
import type { Aperture, GerberLayer, Segment } from "./gerber-parser";
import {
  bufferPolylines,
  circleRing,
  circleSegments,
  differenceInt,
  flattenArc,
  intPathsToPolygons,
  outerRings,
  ringsToIntPaths,
  rotatePoint,
  sweepPattern,
  translateInt,
  unionInt,
  type IntPaths,
  type Polygon,
  type Ring,
} from "./geometry";

export interface RenderOptions {
  /** Maximum chord error for arcs and circles, mm. Default 0.01. */
  tolerance?: number;
}

/** Flatten a chain of segments into a polyline (first point included). */
export function segmentsToPolyline(segments: readonly Segment[], tolerance: number): Point2[] {
  const out: Point2[] = [];
  for (const s of segments) {
    if (out.length === 0) out.push(s.from);
    else {
      const last = out[out.length - 1]!;
      if (last.x !== s.from.x || last.y !== s.from.y) out.push(s.from);
    }
    if (s.kind === "line") out.push(s.to);
    else out.push(...flattenArc(s.from, s.to, s.center, s.clockwise, tolerance));
  }
  return out;
}

function rectRing(cx: number, cy: number, w: number, h: number, rotation = 0): Ring {
  const pts = [
    { x: -w / 2, y: -h / 2 },
    { x: w / 2, y: -h / 2 },
    { x: w / 2, y: h / 2 },
    { x: -w / 2, y: h / 2 },
  ];
  return pts.map((p) => {
    const q = { x: p.x + cx, y: p.y + cy };
    return rotatePoint(q, rotation);
  });
}

function obroundRing(w: number, h: number, tol: number): Ring {
  const r = Math.min(w, h) / 2;
  const half = (Math.max(w, h) - 2 * r) / 2;
  const horizontal = w >= h;
  const c1 = horizontal ? { x: half, y: 0 } : { x: 0, y: half };
  const c2 = horizontal ? { x: -half, y: 0 } : { x: 0, y: -half };
  const start = horizontal ? -Math.PI / 2 : 0;
  const segs = circleSegments(r, tol);
  const n = Math.max(4, Math.ceil(segs / 2));
  const rr = (r * (1 + 1 / Math.cos(Math.PI / (2 * n)))) / 2;
  const out: Ring = [];
  for (let i = 0; i <= n; i++) {
    const a = start + (Math.PI * i) / n;
    out.push({ x: c1.x + rr * Math.cos(a), y: c1.y + rr * Math.sin(a) });
  }
  for (let i = 0; i <= n; i++) {
    const a = start + Math.PI + (Math.PI * i) / n;
    out.push({ x: c2.x + rr * Math.cos(a), y: c2.y + rr * Math.sin(a) });
  }
  return out;
}

function regularPolygon(
  cx: number,
  cy: number,
  diameter: number,
  n: number,
  rotation: number,
): Ring {
  const out: Ring = [];
  const count = Math.max(3, n);
  for (let i = 0; i < count; i++) {
    const a = ((rotation + (360 * i) / count) * Math.PI) / 180;
    out.push({ x: cx + (diameter / 2) * Math.cos(a), y: cy + (diameter / 2) * Math.sin(a) });
  }
  return out;
}

/** Dark/clear shapes of a macro primitive at the aperture origin. */
function primitiveShapes(p: MacroPrimitive, tol: number): { dark: boolean; paths: IntPaths } {
  const rot = (ring: Ring, deg: number): Ring => ring.map((q) => rotatePoint(q, deg));
  switch (p.kind) {
    case "circle":
      return {
        dark: p.dark,
        paths: ringsToIntPaths([rot(circleRing(p.x, p.y, p.diameter / 2, tol), p.rotation)]),
      };
    case "vectorLine": {
      const dx = p.x2 - p.x1;
      const dy = p.y2 - p.y1;
      const len = Math.hypot(dx, dy);
      if (len === 0 || p.width === 0) return { dark: p.dark, paths: [] };
      const nx = (-dy / len) * (p.width / 2);
      const ny = (dx / len) * (p.width / 2);
      const ring = [
        { x: p.x1 + nx, y: p.y1 + ny },
        { x: p.x2 + nx, y: p.y2 + ny },
        { x: p.x2 - nx, y: p.y2 - ny },
        { x: p.x1 - nx, y: p.y1 - ny },
      ];
      return { dark: p.dark, paths: ringsToIntPaths([rot(ring, p.rotation)]) };
    }
    case "centerLine":
      return {
        dark: p.dark,
        paths: ringsToIntPaths([rectRing(p.x, p.y, p.width, p.height, p.rotation)]),
      };
    case "outline": {
      const pts = p.points.slice();
      const first = pts[0];
      const last = pts[pts.length - 1];
      if (first && last && first.x === last.x && first.y === last.y) pts.pop();
      return { dark: p.dark, paths: ringsToIntPaths([rot(pts, p.rotation)]) };
    }
    case "polygon": {
      const ring = regularPolygon(p.x, p.y, p.diameter, p.vertices, 0);
      return { dark: p.dark, paths: ringsToIntPaths([rot(ring, p.rotation)]) };
    }
    case "thermal": {
      // Built at the origin (annulus minus a rotated cross), then moved to the rotated centre.
      const annulus = differenceInt(
        ringsToIntPaths([circleRing(0, 0, p.outer / 2, tol)]),
        ringsToIntPaths([circleRing(0, 0, p.inner / 2, tol)]),
      );
      const big = p.outer * 2;
      const cross = ringsToIntPaths([
        rectRing(0, 0, big, p.gap, p.rotation),
        rectRing(0, 0, p.gap, big, p.rotation),
      ]);
      const c = rotatePoint({ x: p.x, y: p.y }, p.rotation);
      return { dark: true, paths: translateInt(differenceInt(annulus, cross), c.x, c.y) };
    }
  }
}

/** Filled geometry of an aperture at the origin (integer paths, non-zero fill). */
export function apertureShape(ap: Aperture, tol: number): IntPaths {
  let shape: IntPaths;
  let hole: number | undefined;
  switch (ap.kind) {
    case "circle":
      shape = ringsToIntPaths([circleRing(0, 0, ap.diameter / 2, tol)]);
      hole = ap.hole;
      break;
    case "rect":
      shape = ringsToIntPaths([rectRing(0, 0, ap.width, ap.height)]);
      hole = ap.hole;
      break;
    case "obround":
      shape = ringsToIntPaths([obroundRing(ap.width, ap.height, tol)]);
      hole = ap.hole;
      break;
    case "polygon":
      shape = ringsToIntPaths([regularPolygon(0, 0, ap.diameter, ap.vertices, ap.rotation)]);
      hole = ap.hole;
      break;
    case "macro": {
      shape = [];
      for (const prim of ap.primitives) {
        const s = primitiveShapes(prim, tol);
        if (s.paths.length === 0) continue;
        shape = s.dark ? unionInt([...shape, ...s.paths]) : differenceInt(shape, s.paths);
      }
      return shape;
    }
  }
  if (hole && hole > 0)
    shape = differenceInt(shape, ringsToIntPaths([circleRing(0, 0, hole / 2, tol)]));
  return shape;
}

/** Render a Gerber layer to polygons with holes (mm). */
export function gerberToPolygons(layer: GerberLayer, opts: RenderOptions = {}): Polygon[] {
  const tol = opts.tolerance ?? 0.01;
  const shapeCache = new Map<number, IntPaths>();
  const shapeOf = (code: number): IntPaths => {
    let s = shapeCache.get(code);
    if (!s) {
      const ap = layer.apertures.get(code);
      s = ap ? apertureShape(ap, tol) : [];
      shapeCache.set(code, s);
    }
    return s;
  };

  let acc: IntPaths = [];
  let group: IntPaths = [];
  let groupDark = true;
  // Circular strokes are batched per radius (one ClipperOffset run each) within a polarity group.
  let roundStrokes = new Map<number, Point2[][]>();

  const flush = (): void => {
    for (const [radius, lines] of roundStrokes) group.push(...bufferPolylines(lines, radius, tol));
    roundStrokes = new Map();
    if (group.length === 0) return;
    acc = groupDark ? unionInt([...acc, ...group]) : differenceInt(acc, unionInt(group));
    group = [];
  };

  for (const obj of layer.objects) {
    if (obj.dark !== groupDark) {
      flush();
      groupDark = obj.dark;
    }
    if (obj.kind === "flash") {
      group.push(...translateInt(shapeOf(obj.aperture), obj.at.x, obj.at.y));
    } else if (obj.kind === "region") {
      const rings = obj.contours.map((c) => {
        const pts = segmentsToPolyline(c, tol);
        const first = pts[0];
        const last = pts[pts.length - 1];
        if (pts.length > 1 && first && last && first.x === last.x && first.y === last.y) pts.pop();
        return pts;
      });
      group.push(...ringsToIntPaths(rings));
    } else {
      const ap = layer.apertures.get(obj.aperture);
      if (!ap) continue;
      const line = segmentsToPolyline(obj.segments, tol);
      if (ap.kind === "circle") {
        if (ap.diameter <= 0) continue;
        const r = ap.diameter / 2;
        const list = roundStrokes.get(r) ?? [];
        list.push(line);
        roundStrokes.set(r, list);
      } else {
        for (const pattern of outerRings(shapeOf(obj.aperture))) {
          group.push(...sweepPattern(pattern, line));
        }
      }
    }
  }
  flush();
  return intPathsToPolygons(acc);
}
