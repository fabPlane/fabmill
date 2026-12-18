/**
 * Host-side surface levelling for controllers without G32: a bilinear height map from a probe
 * grid, and a pass that splits G1 moves into short segments and adds the interpolated Z offset.
 */
import { fmt } from "./gcode-program";

export interface HeightMapInit {
  originX: number;
  originY: number;
  spacingX: number;
  spacingY: number;
  nx: number;
  ny: number;
  /** Row-major Z values: values[j * nx + i] is the height at (originX + i*spacingX, originY + j*spacingY). */
  values: readonly number[];
}

export class HeightMap {
  readonly originX: number;
  readonly originY: number;
  readonly spacingX: number;
  readonly spacingY: number;
  readonly nx: number;
  readonly ny: number;
  readonly values: readonly number[];

  constructor(init: HeightMapInit) {
    if (init.nx < 1 || init.ny < 1 || init.values.length !== init.nx * init.ny) {
      throw new Error(
        `height map needs nx*ny = ${init.nx * init.ny} values, got ${init.values.length}`,
      );
    }
    this.originX = init.originX;
    this.originY = init.originY;
    this.spacingX = init.spacingX;
    this.spacingY = init.spacingY;
    this.nx = init.nx;
    this.ny = init.ny;
    this.values = init.values;
  }

  private value(i: number, j: number): number {
    return this.values[j * this.nx + i] ?? 0;
  }

  /** Bilinear interpolation, clamped to the grid edges. */
  at(x: number, y: number): number {
    const fx = this.nx > 1 && this.spacingX > 0 ? (x - this.originX) / this.spacingX : 0;
    const fy = this.ny > 1 && this.spacingY > 0 ? (y - this.originY) / this.spacingY : 0;
    const cx = Math.min(Math.max(fx, 0), this.nx - 1);
    const cy = Math.min(Math.max(fy, 0), this.ny - 1);
    const i0 = Math.min(Math.floor(cx), Math.max(0, this.nx - 2));
    const j0 = Math.min(Math.floor(cy), Math.max(0, this.ny - 2));
    const i1 = Math.min(i0 + 1, this.nx - 1);
    const j1 = Math.min(j0 + 1, this.ny - 1);
    const tx = cx - i0;
    const ty = cy - j0;
    const a = this.value(i0, j0) * (1 - tx) + this.value(i1, j0) * tx;
    const b = this.value(i0, j1) * (1 - tx) + this.value(i1, j1) * tx;
    return a * (1 - ty) + b * ty;
  }
}

export interface ApplyHeightMapOptions {
  /** Longest G1 segment after splitting, mm. Default 1. */
  maxSegmentMm?: number;
  /** Drop G32 lines (the host is doing the levelling instead). Default true. */
  removeG32?: boolean;
}

const WORD = /([A-Z])\s*([-+]?\d*\.?\d+)/g;

/**
 * Apply a height map to absolute-mode G-code. G0/G1 moves get Z + map.at(x, y); G1 moves with XY
 * motion are split into segments no longer than `maxSegmentMm`. Arcs (G2/G3) are passed through
 * unchanged, other lines are copied verbatim. Assumes the program uses G90.
 */
export function applyHeightMap(
  lines: readonly string[],
  map: HeightMap,
  opts: ApplyHeightMapOptions = {},
): string[] {
  const maxSeg = opts.maxSegmentMm ?? 1;
  const removeG32 = opts.removeG32 ?? true;
  const out: string[] = [];
  let x = 0;
  let y = 0;
  let z = 0;
  let motion: 0 | 1 | null = null;
  for (const line of lines) {
    const code = line
      .replace(/\(.*?\)/g, "")
      .replace(/;.*$/, "")
      .trim()
      .toUpperCase();
    if (code === "") {
      out.push(line);
      continue;
    }
    const words = [...code.matchAll(WORD)].map((m) => ({ l: m[1]!, v: Number(m[2]) }));
    const gs = words.filter((w) => w.l === "G").map((w) => w.v);
    if (gs.includes(32) && removeG32) continue;
    // Non-motion or special G codes pass through untouched.
    if (gs.some((g) => [10, 28, 30, 38.2, 38.3, 38.4, 38.5, 53, 92, 2, 3].includes(g))) {
      if (gs.includes(2) || gs.includes(3)) {
        motion = null;
        const nx = words.find((w) => w.l === "X");
        const ny = words.find((w) => w.l === "Y");
        const nz = words.find((w) => w.l === "Z");
        if (nx) x = nx.v;
        if (ny) y = ny.v;
        if (nz) z = nz.v;
      }
      out.push(line);
      continue;
    }
    if (gs.includes(0)) motion = 0;
    if (gs.includes(1)) motion = 1;
    const wx = words.find((w) => w.l === "X");
    const wy = words.find((w) => w.l === "Y");
    const wz = words.find((w) => w.l === "Z");
    if (motion === null || (!wx && !wy && !wz)) {
      out.push(line);
      continue;
    }
    const f = words.find((w) => w.l === "F");
    const tx = wx ? wx.v : x;
    const ty = wy ? wy.v : y;
    const tz = wz ? wz.v : z;
    const g = motion === 0 ? "G0" : "G1";
    const fWord = f ? ` F${fmt(f.v)}` : "";
    const len = Math.hypot(tx - x, ty - y);
    const n = motion === 1 && len > maxSeg ? Math.ceil(len / maxSeg) : 1;
    for (let k = 1; k <= n; k++) {
      const t = k / n;
      const px = x + (tx - x) * t;
      const py = y + (ty - y) * t;
      const pz = z + (tz - z) * t + map.at(px, py);
      out.push(`${g} X${fmt(px)} Y${fmt(py)} Z${fmt(pz)}${k === 1 ? fWord : ""}`);
    }
    x = tx;
    y = ty;
    z = tz;
  }
  return out;
}
