/**
 * Bilinear height map produced by G32 autolevel probing. Values are work-Z heights of the probed
 * surface at grid nodes (machine XY). The machine adds at(x, y) to every commanded Z while
 * compensation is active.
 */

export interface HeightMapData {
  originX: number;
  originY: number;
  stepX: number;
  stepY: number;
  nx: number;
  ny: number;
  /** Row-major: values[j * nx + i]. */
  values: number[];
}

export class HeightMap {
  constructor(readonly data: HeightMapData) {
    if (data.values.length !== data.nx * data.ny) throw new Error("height map size mismatch");
  }

  value(i: number, j: number): number {
    return this.data.values[j * this.data.nx + i] ?? 0;
  }

  /** Bilinear interpolation, clamped to the grid edges. */
  at(x: number, y: number): number {
    const d = this.data;
    const fx = d.stepX > 0 ? Math.min(d.nx - 1, Math.max(0, (x - d.originX) / d.stepX)) : 0;
    const fy = d.stepY > 0 ? Math.min(d.ny - 1, Math.max(0, (y - d.originY) / d.stepY)) : 0;
    const i0 = Math.min(d.nx - 2, Math.floor(fx));
    const j0 = Math.min(d.ny - 2, Math.floor(fy));
    if (d.nx < 2 || d.ny < 2) return this.value(0, 0);
    const tx = fx - i0;
    const ty = fy - j0;
    const a = this.value(i0, j0);
    const b = this.value(i0 + 1, j0);
    const c = this.value(i0, j0 + 1);
    const e = this.value(i0 + 1, j0 + 1);
    return a * (1 - tx) * (1 - ty) + b * tx * (1 - ty) + c * (1 - tx) * ty + e * tx * ty;
  }

  range(): { min: number; max: number } {
    return {
      min: Math.min(...this.data.values),
      max: Math.max(...this.data.values),
    };
  }

  toJSON(): HeightMapData {
    return structuredClone(this.data);
  }
}
