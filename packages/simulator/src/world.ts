/**
 * The physical world under the spindle: bed, a warped copper-clad board and the tool setter.
 * Probing and cut-depth accounting both ask this module "where is the surface at (x, y)?".
 */
import type { Preset } from "./presets";

export interface SurfaceHit {
  z: number;
  kind: "board" | "bed";
}

export class World {
  readonly bedZ: number;
  readonly boardTop: number;
  private readonly warpScale: number;
  private readonly warpOffset: number;

  constructor(readonly preset: Preset) {
    this.bedZ = preset.bedZ;
    this.boardTop = preset.bedZ + preset.stock.thickness;
    // Normalise the raw warp shape so its peak-to-peak over the stock equals preset.stock.warp.
    let min = Infinity;
    let max = -Infinity;
    for (let i = 0; i <= 40; i++) {
      for (let j = 0; j <= 40; j++) {
        const w = rawWarp(i / 40, j / 40);
        min = Math.min(min, w);
        max = Math.max(max, w);
      }
    }
    this.warpScale = max > min ? preset.stock.warp / (max - min) : 0;
    this.warpOffset = min;
  }

  insideStock(x: number, y: number): boolean {
    const s = this.preset.stock;
    return x >= s.origin.x && x <= s.origin.x + s.width && y >= s.origin.y && y <= s.origin.y + s.height;
  }

  /** Warp height above the flat board top at machine (x, y), 0..warp. */
  warpAt(x: number, y: number): number {
    const s = this.preset.stock;
    const u = Math.min(1, Math.max(0, (x - s.origin.x) / s.width));
    const v = Math.min(1, Math.max(0, (y - s.origin.y) / s.height));
    return (rawWarp(u, v) - this.warpOffset) * this.warpScale;
  }

  /** Top surface (machine Z) at (x, y): copper top on the stock, otherwise the bed. */
  surfaceAt(x: number, y: number): SurfaceHit {
    if (this.insideStock(x, y)) return { z: this.boardTop + this.warpAt(x, y), kind: "board" };
    return { z: this.bedZ, kind: "bed" };
  }

  /** Bottom of the copper-clad board at (x, y) (warp bends the whole board). */
  boardBottomAt(x: number, y: number): number {
    return this.bedZ + (this.insideStock(x, y) ? this.warpAt(x, y) : 0);
  }

  /** Is the tool setter plunger under (x, y)? Returns its top Z. */
  setterAt(x: number, y: number): number | null {
    const t = this.preset.toolSetter;
    return Math.hypot(x - t.x, y - t.y) <= t.radius ? t.topZ : null;
  }
}

/** Smooth bow + twist, the typical shape of a clamped FR4 panel. */
function rawWarp(u: number, v: number): number {
  const bow = 1 - ((2 * u - 1) ** 2 * 0.7 + (2 * v - 1) ** 2 * 0.3);
  const twist = (u - 0.5) * (v - 0.5) * 1.6;
  const tilt = 0.25 * u;
  return bow * 0.6 + twist + tilt;
}
