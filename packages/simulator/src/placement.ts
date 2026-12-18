/**
 * Board placement on the virtual stock. The presets carry a default 160 × 110 mm copper-clad
 * panel and a suggested work origin; a board that does not fit inside that panel from that origin
 * would hang over the bed, so the simulator would probe the bed (a 1.6 mm "warp"), cut too
 * deep / too shallow and report cuts into the spoilboard. `placeBoardOnStock` picks a work origin
 * that keeps the whole board (plus a margin) on the panel, growing the panel when the board is
 * larger than it, and returns a preset copy with the stock and work origin adjusted.
 */
import type { Preset } from "./presets";

export interface BoardSize {
  width: number;
  height: number;
}

export interface StockPlacement {
  /** Copy of the preset with `stock` and `workOrigin` adjusted for this board. */
  preset: Preset;
  /** Machine coordinates of the board's lower-left corner (work 0,0) and its nominal top Z. */
  workOrigin: { x: number; y: number; z: number };
  stock: Preset["stock"];
  /** Board rectangle in machine coordinates. */
  board: { x: number; y: number; width: number; height: number };
  /** Margin kept between the board and every stock edge, mm. */
  margin: number;
  /** True when the stock had to be enlarged beyond the preset's panel. */
  resized: boolean;
  /** True when board + margin fits inside the stock and the stock inside the machine travel. */
  fits: boolean;
  notes: string[];
}

export interface PlacementOptions {
  /** Clear border between board and stock edge, mm (default 5; must cover the outline tool). */
  margin?: number;
}

export function placeBoardOnStock(preset: Preset, board: BoardSize, opts: PlacementOptions = {}): StockPlacement {
  const margin = opts.margin ?? 5;
  const p: Preset = structuredClone(preset);
  const notes: string[] = [];
  const st = p.stock;
  const needW = board.width + 2 * margin;
  const needH = board.height + 2 * margin;
  let resized = false;
  if (needW > st.width || needH > st.height) {
    const w = Math.max(st.width, Math.ceil(needW));
    const h = Math.max(st.height, Math.ceil(needH));
    notes.push(`stock enlarged from ${st.width} × ${st.height} to ${w} × ${h} mm to fit the ${board.width.toFixed(1)} × ${board.height.toFixed(1)} mm board`);
    st.width = w;
    st.height = h;
    resized = true;
  }
  // Keep the panel inside the machine travel.
  st.origin.x = clamp(st.origin.x, 0, Math.max(0, p.travel.x - st.width));
  st.origin.y = clamp(st.origin.y, 0, Math.max(0, p.travel.y - st.height));
  const fitsTravel = st.width <= p.travel.x && st.height <= p.travel.y;
  if (!fitsTravel) notes.push(`board does not fit the machine travel (${p.travel.x} × ${p.travel.y} mm)`);
  // Prefer the preset's suggested origin when the board fits from there; otherwise centre it.
  let x = p.workOrigin.x;
  let y = p.workOrigin.y;
  const fitsFrom = (ox: number, oy: number) =>
    ox >= st.origin.x + margin - 1e-9 &&
    oy >= st.origin.y + margin - 1e-9 &&
    ox + board.width <= st.origin.x + st.width - margin + 1e-9 &&
    oy + board.height <= st.origin.y + st.height - margin + 1e-9;
  if (!fitsFrom(x, y)) {
    x = round3(st.origin.x + (st.width - board.width) / 2);
    y = round3(st.origin.y + (st.height - board.height) / 2);
    notes.push(`board centred on the stock: work origin moved from (${p.workOrigin.x}, ${p.workOrigin.y}) to (${x}, ${y})`);
  }
  p.workOrigin = { x, y };
  const z = p.bedZ + st.thickness;
  return {
    preset: p,
    workOrigin: { x, y, z },
    stock: st,
    board: { x, y, width: board.width, height: board.height },
    margin,
    resized,
    fits: fitsTravel && fitsFrom(x, y),
    notes,
  };
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const round3 = (v: number) => Math.round(v * 1000) / 1000;
