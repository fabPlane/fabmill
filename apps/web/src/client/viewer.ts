/**
 * Canvas toolpath viewer: board, stock, copper, the simulated toolpaths (isolation, slots,
 * outline), drills (PTH / NPTH), tabs, the autolevel probe grid and DFM findings, with pan/zoom,
 * per-layer and per-tool visibility and a playback time cut-off (executed moves bright, the rest
 * ghosted, the tool head at the current position).
 */
import type { RunView } from "../view";

export type LayerId =
  | "stock"
  | "board"
  | "copper"
  | "isolation"
  | "drillsPth"
  | "drillsNpth"
  | "slots"
  | "outline"
  | "tabs"
  | "autolevel"
  | "moves"
  | "dfm"
  | "head";

export const LAYERS: Array<{ id: LayerId; label: string; color: string; on: boolean }> = [
  { id: "stock", label: "Stock (virtual)", color: "#2a3646", on: true },
  { id: "board", label: "Board outline", color: "#3f8f6a", on: true },
  { id: "copper", label: "Copper", color: "#c8834a", on: true },
  { id: "isolation", label: "Isolation paths", color: "#22d3ee", on: true },
  { id: "drillsPth", label: "Drills · PTH", color: "#facc15", on: true },
  { id: "drillsNpth", label: "Drills · NPTH", color: "#e2e8f0", on: true },
  { id: "slots", label: "Routed slots (G85)", color: "#f472b6", on: true },
  { id: "outline", label: "Outline cutout", color: "#fb923c", on: true },
  { id: "tabs", label: "Tabs", color: "#fde047", on: true },
  { id: "autolevel", label: "Autolevel probe grid", color: "#a78bfa", on: true },
  { id: "moves", label: "Rapids / air moves", color: "#64748b", on: false },
  { id: "dfm", label: "Clearance findings", color: "#f87171", on: true },
  { id: "head", label: "Tool head", color: "#ffffff", on: true },
];

const TOOL_PALETTE = ["#22d3ee", "#facc15", "#fb923c", "#a3e635", "#f472b6", "#c084fc", "#60a5fa", "#34d399", "#fda4af", "#fcd34d", "#93c5fd", "#f9a8d4", "#86efac", "#fdba74", "#d8b4fe"];

export function toolColor(view: RunView | null, tool: number): string {
  const t = view?.tools.find((x) => x.number === tool);
  if (t?.purpose === "isolation") return "#22d3ee";
  if (t?.purpose === "outline") return "#fb923c";
  const drills = view?.tools.filter((x) => x.purpose === "drill").map((x) => x.number) ?? [];
  const i = Math.max(0, drills.indexOf(tool));
  return TOOL_PALETTE[(i + 1) % TOOL_PALETTE.length]!;
}

interface Group {
  layer: LayerId;
  tool: number;
  idx: Int32Array;
  t0: Float32Array;
}

export interface Playhead {
  /** Segment index active at the time (or -1). */
  index: number;
  x: number;
  y: number;
  z: number;
  tool: number;
  category: number;
  line: number;
  cutting: boolean;
}

export class Viewer {
  private ctx: CanvasRenderingContext2D;
  private view: RunView | null = null;
  private f: Float32Array = new Float32Array(0);
  private n = 0;
  private stride = 11;
  private groups: Group[] = [];
  private allT0: Float32Array = new Float32Array(0);
  private layers = new Map<LayerId, boolean>(LAYERS.map((l) => [l.id, l.on]));
  private hiddenTools = new Set<number>();
  private time = Infinity;
  private s = 4;
  private tx = 0;
  private ty = 0;
  private dpr = 1;
  private dirty = true;
  private selected = -1;
  onCursor: (x: number | null, y: number | null) => void = () => {};

  constructor(private canvas: HTMLCanvasElement) {
    this.ctx = canvas.getContext("2d")!;
    new ResizeObserver(() => this.resize()).observe(canvas);
    this.bindInput();
    const loop = () => {
      if (this.dirty) {
        this.dirty = false;
        this.draw();
      }
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  }

  get hasRun(): boolean {
    return this.view !== null;
  }

  setRun(view: RunView, trace: Float32Array): void {
    this.view = view;
    this.f = trace;
    this.stride = view.trace.stride;
    this.n = Math.floor(trace.length / this.stride);
    this.allT0 = new Float32Array(this.n);
    const purpose = new Map(view.tools.map((t) => [t.number, t.purpose]));
    const buckets = new Map<string, { layer: LayerId; tool: number; idx: number[] }>();
    for (let i = 0; i < this.n; i++) {
      const o = i * this.stride;
      this.allT0[i] = trace[o + 6]!;
      const flags = trace[o + 9]!;
      const cat = flags & 15;
      const cutting = (flags & 16) !== 0;
      const tool = trace[o + 8]!;
      let layer: LayerId | null = null;
      if (cutting) {
        const p = purpose.get(tool);
        const lateral = Math.abs(trace[o + 3]! - trace[o]!) + Math.abs(trace[o + 4]! - trace[o + 1]!) > 1e-6;
        if (p === "outline") layer = "outline";
        else if (p === "drill") layer = lateral ? "slots" : null;
        else layer = "isolation";
      } else if (cat <= 2) {
        layer = "moves"; // rapid / feed / plunge in air
      }
      if (!layer) continue;
      const key = `${layer}:${tool}`;
      let b = buckets.get(key);
      if (!b) buckets.set(key, (b = { layer, tool, idx: [] }));
      b.idx.push(i);
    }
    this.groups = [...buckets.values()].map((b) => {
      const idx = Int32Array.from(b.idx);
      const t0 = new Float32Array(idx.length);
      idx.forEach((i, k) => (t0[k] = trace[i * this.stride + 6]!));
      return { layer: b.layer, tool: b.tool, idx, t0 };
    });
    // Draw order: moves under everything, outline, isolation, slots on top.
    const order: LayerId[] = ["moves", "outline", "isolation", "slots"];
    this.groups.sort((a, b) => order.indexOf(a.layer) - order.indexOf(b.layer));
    this.time = Infinity;
    this.selected = -1;
    this.fit();
  }

  get totalTime(): number {
    return this.view?.timeline.totalS ?? 0;
  }

  setTime(t: number): void {
    this.time = t;
    this.dirty = true;
  }

  setLayer(id: LayerId, on: boolean): void {
    this.layers.set(id, on);
    this.dirty = true;
  }

  layerOn(id: LayerId): boolean {
    return this.layers.get(id) ?? false;
  }

  setToolVisible(tool: number, on: boolean): void {
    if (on) this.hiddenTools.delete(tool);
    else this.hiddenTools.add(tool);
    this.dirty = true;
  }

  selectFinding(i: number): void {
    this.selected = i;
    const f = this.view?.dfm?.findings[i];
    if (f) this.focus(f.at.x, f.at.y, 3);
    this.dirty = true;
  }

  /** Where the machine is at the current time. */
  playhead(): Playhead | null {
    if (!this.view || this.n === 0) return null;
    const T = Math.min(this.time, this.totalTime);
    let i = upperBound(this.allT0, T) - 1;
    if (i < 0) i = 0;
    const o = i * this.stride;
    const f = this.f;
    const t0 = f[o + 6]!;
    const t1 = f[o + 7]!;
    const u = t1 > t0 ? Math.min(1, Math.max(0, (T - t0) / (t1 - t0))) : 1;
    return {
      index: i,
      x: f[o]! + (f[o + 3]! - f[o]!) * u,
      y: f[o + 1]! + (f[o + 4]! - f[o + 1]!) * u,
      z: f[o + 2]! + (f[o + 5]! - f[o + 2]!) * u,
      tool: f[o + 8]!,
      category: f[o + 9]! & 15,
      line: f[o + 10]!,
      cutting: (f[o + 9]! & 16) !== 0,
    };
  }

  // ---- view transform ----

  fit(): void {
    const v = this.view;
    const W = this.canvas.clientWidth || 800;
    const H = this.canvas.clientHeight || 600;
    const bw = v ? v.board.width : 100;
    const bh = v ? v.board.height : 100;
    const pad = 36;
    this.s = Math.max(0.2, Math.min((W - 2 * pad) / (bw + 2), (H - 2 * pad) / (bh + 2)));
    this.tx = W / 2 - (bw / 2) * this.s;
    this.ty = H / 2 + (bh / 2) * this.s;
    this.dirty = true;
  }

  /** Whole stock in view. */
  reset(): void {
    const v = this.view;
    if (!v) return this.fit();
    const W = this.canvas.clientWidth || 800;
    const H = this.canvas.clientHeight || 600;
    const { x, y, width, height } = v.stock;
    this.s = Math.min((W - 40) / width, (H - 40) / height);
    this.tx = W / 2 - (x + width / 2) * this.s;
    this.ty = H / 2 + (y + height / 2) * this.s;
    this.dirty = true;
  }

  zoom(factor: number, cx?: number, cy?: number): void {
    const W = this.canvas.clientWidth;
    const H = this.canvas.clientHeight;
    const px = cx ?? W / 2;
    const py = cy ?? H / 2;
    const wx = (px - this.tx) / this.s;
    const wy = (this.ty - py) / this.s;
    this.s = Math.min(2000, Math.max(0.2, this.s * factor));
    this.tx = px - wx * this.s;
    this.ty = py + wy * this.s;
    this.dirty = true;
  }

  focus(x: number, y: number, spanMm: number): void {
    const W = this.canvas.clientWidth;
    const H = this.canvas.clientHeight;
    this.s = Math.min(W, H) / spanMm;
    this.tx = W / 2 - x * this.s;
    this.ty = H / 2 + y * this.s;
    this.dirty = true;
  }

  private resize(): void {
    this.dpr = window.devicePixelRatio || 1;
    const w = this.canvas.clientWidth;
    const h = this.canvas.clientHeight;
    this.canvas.width = Math.round(w * this.dpr);
    this.canvas.height = Math.round(h * this.dpr);
    if (this.view && this.s === 4) this.fit();
    this.dirty = true;
  }

  private bindInput(): void {
    const c = this.canvas;
    let drag: { x: number; y: number; tx: number; ty: number } | null = null;
    c.addEventListener("wheel", (e) => {
      e.preventDefault();
      const r = c.getBoundingClientRect();
      this.zoom(Math.exp(-e.deltaY * 0.0015), e.clientX - r.left, e.clientY - r.top);
    }, { passive: false });
    c.addEventListener("pointerdown", (e) => {
      drag = { x: e.clientX, y: e.clientY, tx: this.tx, ty: this.ty };
      c.setPointerCapture(e.pointerId);
      c.classList.add("dragging");
    });
    c.addEventListener("pointermove", (e) => {
      const r = c.getBoundingClientRect();
      const px = e.clientX - r.left;
      const py = e.clientY - r.top;
      this.onCursor((px - this.tx) / this.s, (this.ty - py) / this.s);
      if (!drag) return;
      this.tx = drag.tx + (e.clientX - drag.x);
      this.ty = drag.ty + (e.clientY - drag.y);
      this.dirty = true;
    });
    const end = () => {
      drag = null;
      c.classList.remove("dragging");
    };
    c.addEventListener("pointerup", end);
    c.addEventListener("pointercancel", end);
    c.addEventListener("pointerleave", () => this.onCursor(null, null));
    c.addEventListener("dblclick", () => this.fit());
  }

  // ---- drawing ----

  private X(x: number): number {
    return this.tx + x * this.s;
  }

  private Y(y: number): number {
    return this.ty - y * this.s;
  }

  private draw(): void {
    const ctx = this.ctx;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    this.drawGrid();
    const v = this.view;
    if (!v) return;
    const on = (id: LayerId) => this.layers.get(id) ?? false;
    const T = this.time;
    const total = this.totalTime;
    const ghost = T < total - 1e-6;

    if (on("stock")) {
      ctx.fillStyle = "#17212d";
      ctx.strokeStyle = "#2c3a4c";
      ctx.lineWidth = 1;
      ctx.fillRect(this.X(v.stock.x), this.Y(v.stock.y + v.stock.height), v.stock.width * this.s, v.stock.height * this.s);
      ctx.strokeRect(this.X(v.stock.x), this.Y(v.stock.y + v.stock.height), v.stock.width * this.s, v.stock.height * this.s);
    }
    if (on("board")) {
      ctx.beginPath();
      for (const ring of v.board.outline) this.ring(ring);
      ctx.fillStyle = "#123326";
      ctx.fill("evenodd");
    }
    if (on("copper")) {
      ctx.beginPath();
      for (const poly of v.copper) for (const ring of poly) this.ring(ring);
      ctx.fillStyle = "rgba(200, 131, 74, 0.55)";
      ctx.fill("evenodd");
    }
    if (on("board")) {
      ctx.beginPath();
      for (const ring of v.board.outline) this.ring(ring);
      ctx.strokeStyle = "#4fb286";
      ctx.lineWidth = 1.2;
      ctx.stroke();
    }

    // Toolpaths from the simulated trace.
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    for (const g of this.groups) {
      if (!on(g.layer) || this.hiddenTools.has(g.tool)) continue;
      const dia = v.tools.find((t) => t.number === g.tool)?.diameter ?? 0.2;
      const color = g.layer === "moves" ? "#64748b" : g.layer === "slots" ? "#f472b6" : toolColor(v, g.tool);
      const width = g.layer === "moves" ? 1 : Math.max(1, dia * this.s);
      const count = ghost ? upperBound(g.t0, T) : g.idx.length;
      if (g.layer === "moves") ctx.setLineDash([3, 4]);
      if (ghost && count < g.idx.length) {
        ctx.globalAlpha = g.layer === "moves" ? 0.12 : 0.16;
        this.strokeSegments(g.idx, count, g.idx.length, color, width, Infinity);
      }
      ctx.globalAlpha = g.layer === "moves" ? 0.55 : g.layer === "isolation" ? 0.9 : 0.95;
      this.strokeSegments(g.idx, 0, count, color, width, T);
      ctx.globalAlpha = 1;
      ctx.setLineDash([]);
    }

    // Drills.
    for (const d of v.drills) {
      const layer: LayerId = d.plated === false ? "drillsNpth" : "drillsPth";
      if (!on(layer) || this.hiddenTools.has(d.tool)) continue;
      const done = !ghost || d.t === null || d.t <= T;
      const r = Math.max(1.5, (d.d / 2) * this.s);
      ctx.beginPath();
      ctx.arc(this.X(d.x), this.Y(d.y), r, 0, Math.PI * 2);
      if (layer === "drillsNpth") {
        ctx.fillStyle = done ? "rgba(226, 232, 240, 0.9)" : "rgba(226, 232, 240, 0.12)";
        ctx.fill();
        ctx.strokeStyle = done ? "#0b0f14" : "rgba(226,232,240,0.35)";
        ctx.lineWidth = 1;
        ctx.stroke();
      } else {
        ctx.fillStyle = done ? "rgba(250, 204, 21, 0.92)" : "rgba(250, 204, 21, 0.14)";
        ctx.fill();
        if (r > 3) {
          ctx.beginPath();
          ctx.arc(this.X(d.x), this.Y(d.y), r * 0.45, 0, Math.PI * 2);
          ctx.fillStyle = done ? "#1a1405" : "rgba(26,20,5,0.3)";
          ctx.fill();
        }
      }
    }

    if (on("tabs")) {
      for (const t of v.tabs) {
        const w = Math.max(6, t.width * this.s);
        ctx.fillStyle = "rgba(253, 224, 71, 0.9)";
        ctx.strokeStyle = "#0b0f14";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.rect(this.X(t.x) - w / 2, this.Y(t.y) - w / 2, w, w);
        ctx.fill();
        ctx.stroke();
      }
    }

    if (on("autolevel") && v.heightMap) {
      const hm = v.heightMap;
      const lo = Math.min(...hm.values);
      const hi = Math.max(...hm.values);
      ctx.strokeStyle = "rgba(167, 139, 250, 0.35)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (let i = 0; i < hm.nx; i++) {
        ctx.moveTo(this.X(hm.x0 + i * hm.stepX), this.Y(hm.y0));
        ctx.lineTo(this.X(hm.x0 + i * hm.stepX), this.Y(hm.y0 + (hm.ny - 1) * hm.stepY));
      }
      for (let j = 0; j < hm.ny; j++) {
        ctx.moveTo(this.X(hm.x0), this.Y(hm.y0 + j * hm.stepY));
        ctx.lineTo(this.X(hm.x0 + (hm.nx - 1) * hm.stepX), this.Y(hm.y0 + j * hm.stepY));
      }
      ctx.stroke();
      for (let j = 0; j < hm.ny; j++) {
        for (let i = 0; i < hm.nx; i++) {
          const z = hm.values[j * hm.nx + i] ?? 0;
          const u = hi > lo ? (z - lo) / (hi - lo) : 0.5;
          ctx.beginPath();
          ctx.arc(this.X(hm.x0 + i * hm.stepX), this.Y(hm.y0 + j * hm.stepY), 4, 0, Math.PI * 2);
          ctx.fillStyle = ramp(u);
          ctx.fill();
          ctx.strokeStyle = "#0b0f14";
          ctx.stroke();
        }
      }
    }

    if (on("dfm") && v.dfm) {
      v.dfm.findings.forEach((fd, i) => {
        const r = Math.max(5, fd.gap * this.s * 1.5);
        ctx.beginPath();
        ctx.arc(this.X(fd.at.x), this.Y(fd.at.y), r, 0, Math.PI * 2);
        ctx.strokeStyle = fd.severity === "error" ? "rgba(248, 113, 113, 0.9)" : "rgba(251, 191, 36, 0.8)";
        ctx.lineWidth = i === this.selected ? 3 : 1.3;
        ctx.stroke();
        if (i === this.selected && this.s > 40) {
          ctx.beginPath();
          ctx.moveTo(this.X(fd.a.x), this.Y(fd.a.y));
          ctx.lineTo(this.X(fd.b.x), this.Y(fd.b.y));
          ctx.strokeStyle = "#fff";
          ctx.lineWidth = 2;
          ctx.stroke();
        }
      });
    }

    if (on("head") && ghost) {
      const p = this.playhead();
      if (p) {
        const dia = v.tools.find((t) => t.number === p.tool)?.diameter ?? 0.5;
        const x = this.X(p.x);
        const y = this.Y(p.y);
        const r = Math.max(6, (dia / 2) * this.s);
        ctx.strokeStyle = p.cutting ? "#ffffff" : "rgba(255,255,255,0.7)";
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.arc(x, y, r, 0, Math.PI * 2);
        ctx.moveTo(x - r - 8, y);
        ctx.lineTo(x + r + 8, y);
        ctx.moveTo(x, y - r - 8);
        ctx.lineTo(x, y + r + 8);
        ctx.stroke();
      }
    }
    this.drawScale();
  }

  private strokeSegments(idx: Int32Array, from: number, to: number, color: string, width: number, T: number): void {
    if (to <= from) return;
    const ctx = this.ctx;
    const f = this.f;
    const st = this.stride;
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.beginPath();
    let lx = NaN;
    let ly = NaN;
    for (let k = from; k < to; k++) {
      const o = idx[k]! * st;
      const ax = this.X(f[o]!);
      const ay = this.Y(f[o + 1]!);
      let bx = f[o + 3]!;
      let by = f[o + 4]!;
      const t1 = f[o + 7]!;
      if (T < t1) {
        const t0 = f[o + 6]!;
        const u = t1 > t0 ? Math.max(0, (T - t0) / (t1 - t0)) : 1;
        bx = f[o]! + (bx - f[o]!) * u;
        by = f[o + 1]! + (by - f[o + 1]!) * u;
      }
      if (Math.abs(ax - lx) > 0.01 || Math.abs(ay - ly) > 0.01) ctx.moveTo(ax, ay);
      lx = this.X(bx);
      ly = this.Y(by);
      ctx.lineTo(lx, ly);
    }
    ctx.stroke();
  }

  private ring(flat: number[]): void {
    if (flat.length < 4) return;
    this.ctx.moveTo(this.X(flat[0]!), this.Y(flat[1]!));
    for (let i = 2; i < flat.length; i += 2) this.ctx.lineTo(this.X(flat[i]!), this.Y(flat[i + 1]!));
    this.ctx.closePath();
  }

  private drawGrid(): void {
    const ctx = this.ctx;
    const W = this.canvas.clientWidth;
    const H = this.canvas.clientHeight;
    const step = niceStep(60 / this.s);
    ctx.strokeStyle = "rgba(148, 163, 184, 0.06)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    const x0 = Math.floor(-this.tx / this.s / step) * step;
    for (let x = x0; this.X(x) < W; x += step) {
      ctx.moveTo(Math.round(this.X(x)) + 0.5, 0);
      ctx.lineTo(Math.round(this.X(x)) + 0.5, H);
    }
    const y0 = Math.floor((this.ty - H) / this.s / step) * step;
    for (let y = y0; this.Y(y) > 0; y += step) {
      ctx.moveTo(0, Math.round(this.Y(y)) + 0.5);
      ctx.lineTo(W, Math.round(this.Y(y)) + 0.5);
    }
    ctx.stroke();
    // Work origin axes.
    ctx.strokeStyle = "rgba(56, 189, 248, 0.35)";
    ctx.beginPath();
    ctx.moveTo(this.X(0), this.Y(0));
    ctx.lineTo(this.X(0) + 28, this.Y(0));
    ctx.moveTo(this.X(0), this.Y(0));
    ctx.lineTo(this.X(0), this.Y(0) - 28);
    ctx.stroke();
  }

  private drawScale(): void {
    const ctx = this.ctx;
    const H = this.canvas.clientHeight;
    const W = this.canvas.clientWidth;
    const mm = niceStep(120 / this.s);
    const px = mm * this.s;
    const x = W - px - 18;
    const y = H - 18;
    ctx.strokeStyle = "#94a3b8";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(x, y - 5);
    ctx.lineTo(x, y);
    ctx.lineTo(x + px, y);
    ctx.lineTo(x + px, y - 5);
    ctx.stroke();
    ctx.fillStyle = "#94a3b8";
    ctx.font = "11px ui-monospace, Menlo, monospace";
    ctx.textAlign = "center";
    ctx.fillText(`${mm} mm`, x + px / 2, y - 7);
  }
}

export function upperBound(arr: Float32Array, v: number): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid]! <= v) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function niceStep(raw: number): number {
  const p = 10 ** Math.floor(Math.log10(raw));
  const m = raw / p;
  return (m < 1.5 ? 1 : m < 3.5 ? 2 : m < 7.5 ? 5 : 10) * p;
}

function ramp(u: number): string {
  // indigo → teal → amber
  const stops = [
    [99, 102, 241],
    [45, 212, 191],
    [251, 191, 36],
  ];
  const t = Math.min(1, Math.max(0, u)) * 2;
  const i = Math.min(1, Math.floor(t));
  const k = t - i;
  const a = stops[i]!;
  const b = stops[i + 1]!;
  const c = a.map((v, j) => Math.round(v + (b[j]! - v) * k));
  return `rgb(${c[0]}, ${c[1]}, ${c[2]})`;
}
