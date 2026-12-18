/**
 * Greedy nearest-neighbour ordering to cut down rapid travel. Closed loops may start at any vertex,
 * so each loop is rotated to begin at the vertex nearest the previous end point; open paths may be
 * reversed. Holes are ordered point by point.
 */
import type { Path, Point2 } from "@fab-mill/protocol";

function d2(a: Point2, b: Point2): number {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  return dx * dx + dy * dy;
}

/** Order paths nearest-neighbour starting from `start`. Returns new path objects. */
export function orderPaths(paths: readonly Path[], start: Point2 = { x: 0, y: 0 }): Path[] {
  const left = paths.filter((p) => p.points.length > 0).slice();
  const out: Path[] = [];
  let at = start;
  while (left.length > 0) {
    let bestIdx = 0;
    let bestVertex = 0;
    let bestReverse = false;
    let best = Infinity;
    for (let i = 0; i < left.length; i++) {
      const p = left[i]!;
      if (p.closed) {
        for (let v = 0; v < p.points.length; v++) {
          const dd = d2(at, p.points[v]!);
          if (dd < best) {
            best = dd;
            bestIdx = i;
            bestVertex = v;
          }
        }
      } else {
        const ds = d2(at, p.points[0]!);
        const de = d2(at, p.points[p.points.length - 1]!);
        if (ds < best) {
          best = ds;
          bestIdx = i;
          bestReverse = false;
        }
        if (de < best) {
          best = de;
          bestIdx = i;
          bestReverse = true;
        }
      }
    }
    const chosen = left.splice(bestIdx, 1)[0]!;
    let points: Point2[];
    if (chosen.closed) {
      points = [...chosen.points.slice(bestVertex), ...chosen.points.slice(0, bestVertex)];
      at = points[0]!;
    } else {
      points = bestReverse ? chosen.points.slice().reverse() : chosen.points.slice();
      at = points[points.length - 1]!;
    }
    out.push({ points, closed: chosen.closed });
  }
  return out;
}

/** Order points nearest-neighbour starting from `start`. */
export function orderPoints<T extends Point2>(
  points: readonly T[],
  start: Point2 = { x: 0, y: 0 },
): T[] {
  const left = points.slice();
  const out: T[] = [];
  let at: Point2 = start;
  while (left.length > 0) {
    let bi = 0;
    let best = Infinity;
    for (let i = 0; i < left.length; i++) {
      const dd = d2(at, left[i]!);
      if (dd < best) {
        best = dd;
        bi = i;
      }
    }
    const p = left.splice(bi, 1)[0]!;
    out.push(p);
    at = p;
  }
  return out;
}
