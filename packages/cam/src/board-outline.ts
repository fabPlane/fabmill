/**
 * Board outline from an Edge.Cuts / profile Gerber. CAD tools emit the outline as loose strokes
 * (often one segment per D02/D01 pair, in any order and direction), so we flatten arcs, chain the
 * pieces into closed loops by endpoint matching, and fill them even-odd: the largest loop becomes
 * the board and loops inside it become internal cutouts.
 */
import type { Point2 } from "@fab-mill/protocol";
import { dist, ringArea, ringsEvenOdd, type Polygon, type Ring } from "./geometry";
import type { GerberLayer } from "./gerber-parser";
import { segmentsToPolyline } from "./gerber-render";

export interface BoardOutline {
  /** Board area(s) with internal cutouts as holes, in source (Gerber) coordinates. */
  polygons: Polygon[];
  /** The closed loops found, largest first. */
  loops: Ring[];
  /** Number of chains that could not be closed. */
  openChains: number;
  warnings: string[];
}

export interface OutlineOptions {
  /** Endpoint matching tolerance, mm. Default 0.01. */
  joinTolerance?: number;
  /** Arc chord tolerance, mm. Default 0.01. */
  tolerance?: number;
}

/** Chain open polylines into closed loops. Returns closed rings and leftover open chains. */
export function chainLoops(pieces: Point2[][], tol: number): { loops: Ring[]; open: Point2[][] } {
  const remaining = pieces.filter((p) => p.length >= 2).map((p) => p.slice());
  const loops: Ring[] = [];
  const open: Point2[][] = [];
  while (remaining.length > 0) {
    const chain = remaining.pop()!;
    let grew = true;
    while (grew && dist(chain[0]!, chain[chain.length - 1]!) > tol) {
      grew = false;
      const end = chain[chain.length - 1]!;
      const start = chain[0]!;
      for (let i = 0; i < remaining.length; i++) {
        const p = remaining[i]!;
        const ps = p[0]!;
        const pe = p[p.length - 1]!;
        if (dist(end, ps) <= tol) chain.push(...p.slice(1));
        else if (dist(end, pe) <= tol) chain.push(...p.slice(0, -1).reverse());
        else if (dist(start, pe) <= tol) chain.unshift(...p.slice(0, -1));
        else if (dist(start, ps) <= tol) chain.unshift(...p.slice(1).reverse());
        else continue;
        remaining.splice(i, 1);
        grew = true;
        break;
      }
    }
    if (chain.length >= 3 && dist(chain[0]!, chain[chain.length - 1]!) <= tol) {
      chain.pop();
      if (chain.length >= 3) loops.push(chain);
    } else {
      open.push(chain);
    }
  }
  return { loops, open };
}

export function boardOutlineFromGerber(
  layer: GerberLayer,
  opts: OutlineOptions = {},
): BoardOutline {
  const tol = opts.tolerance ?? 0.01;
  const joinTol = opts.joinTolerance ?? 0.01;
  const warnings: string[] = [];
  const pieces: Point2[][] = [];
  const closedRegions: Ring[] = [];
  for (const obj of layer.objects) {
    if (obj.kind === "stroke") pieces.push(segmentsToPolyline(obj.segments, tol));
    else if (obj.kind === "region") {
      for (const c of obj.contours) closedRegions.push(segmentsToPolyline(c, tol));
    }
  }
  const { loops, open } = chainLoops(pieces, joinTol);
  // Regions on an outline layer are treated as loops as well.
  for (const r of closedRegions) {
    const ring = r.slice();
    if (ring.length > 1 && dist(ring[0]!, ring[ring.length - 1]!) <= joinTol) ring.pop();
    if (ring.length >= 3) loops.push(ring);
  }
  if (open.length > 0)
    warnings.push(`${open.length} outline chain(s) are not closed and were ignored`);
  loops.sort((a, b) => Math.abs(ringArea(b)) - Math.abs(ringArea(a)));
  if (loops.length === 0) warnings.push("no closed board outline found");
  return { polygons: ringsEvenOdd(loops), loops, openChains: open.length, warnings };
}
