/**
 * Trace recorder: everything the virtual machine did, in machine coordinates, for the SVG render
 * and summary.json. Segments are recorded per executed block (or the part executed before a stop).
 */
import type { Vec3 } from "@fab-mill/protocol";
import type { HeightMapData } from "./heightmap";
import type { TimeCategory } from "./motion";

export interface TraceSegment {
  a: Vec3;
  b: Vec3;
  tool: number;
  category: TimeCategory;
  rapid: boolean;
  /** True when the tool tip was below the material surface with the spindle on. */
  cutting: boolean;
  /** Virtual time (ms) at the start and end of the executed move. */
  t0: number;
  t1: number;
  /** 1-based program line that queued the move, when known. */
  line?: number;
}

export interface ProbeMark {
  x: number;
  y: number;
  z: number;
  kind: "surface" | "grid" | "setter";
  hit: boolean;
}

export interface ToolMeta {
  number: number;
  diameter: number;
  kind: string;
  name: string;
}

export class RunningStats {
  count = 0;
  sum = 0;
  sumSq = 0;
  min = Infinity;
  max = -Infinity;

  add(v: number): void {
    this.count++;
    this.sum += v;
    this.sumSq += v * v;
    if (v < this.min) this.min = v;
    if (v > this.max) this.max = v;
  }

  get mean(): number {
    return this.count ? this.sum / this.count : 0;
  }

  get std(): number {
    if (!this.count) return 0;
    return Math.sqrt(Math.max(0, this.sumSq / this.count - this.mean ** 2));
  }

  toJSON(): { count: number; min: number; max: number; mean: number; std: number } | null {
    if (!this.count) return null;
    const r = (n: number) => Math.round(n * 1e5) / 1e5;
    return { count: this.count, min: r(this.min), max: r(this.max), mean: r(this.mean), std: r(this.std) };
  }
}

export interface DepthRecord {
  /** Depth below the (warped) surface along lateral cuts. */
  lateral: RunningStats;
  /** Depth below the surface at the bottom of plunges (drill hits). */
  plunge: RunningStats;
  /** Surface height variation seen under this tool's cuts (what autolevel had to absorb). */
  surface: RunningStats;
  /** Lateral cut length, mm. */
  cutLength: number;
}

export interface TraceEvent {
  atMs: number;
  kind: "error" | "alarm" | "warning" | "info";
  code?: number;
  text: string;
  line?: string;
}

export class TraceRecorder {
  readonly segments: TraceSegment[] = [];
  readonly probes: ProbeMark[] = [];
  readonly toolChanges: Array<{ atMs: number; from: number; to: number; tlo: number | null }> = [];
  readonly time: Partial<Record<TimeCategory, number>> = {};
  readonly events: TraceEvent[] = [];
  readonly warnings = new Map<string, number>();
  readonly depth = new Map<number, DepthRecord>();
  readonly tools = new Map<number, ToolMeta>();
  /** Holes drilled (one entry per hole: repeated plunges at the same spot count once). */
  readonly drillHits: Array<{ x: number; y: number; tool: number; atMs?: number; depth?: number }> = [];
  /** Slots milled by drill bits (one entry per slot, passes merged). */
  readonly slotCuts: Array<{
    atMs?: number;
    a: { x: number; y: number };
    b: { x: number; y: number };
    last: { x: number; y: number };
    tool: number;
  }> = [];
  /** Work offset (machine = work + offset) in effect at the first cut. */
  workOffset: Vec3 | null = null;
  heightMap: HeightMapData | null = null;
  linesProcessed = 0;
  /** Tool changes that needed the operator (manual fallback for tools outside the ATC rack). */
  manualToolChanges = 0;
  /** Set by the machine: compensation active during cutting. */
  compensated = false;

  addTime(cat: TimeCategory, ms: number): void {
    this.time[cat] = (this.time[cat] ?? 0) + ms;
  }

  warn(key: string, atMs: number, line?: string): void {
    const n = this.warnings.get(key) ?? 0;
    this.warnings.set(key, n + 1);
    if (n === 0) this.events.push({ atMs, kind: "warning", text: key, ...(line ? { line } : {}) });
  }

  /** Record a drill plunge; plunges at a slot end or an already drilled spot are not new holes. */
  addDrillHit(x: number, y: number, tool: number, atMs?: number, depth?: number): void {
    const near = (p: { x: number; y: number }) => Math.hypot(p.x - x, p.y - y) < 0.01;
    const last = this.drillHits.at(-1);
    if (last && last.tool === tool && near(last)) {
      if (depth !== undefined) last.depth = Math.max(last.depth ?? 0, depth);
      return;
    }
    this.drillHits.push({ x, y, tool, ...(atMs !== undefined ? { atMs } : {}), ...(depth !== undefined ? { depth } : {}) });
  }

  /**
   * Record sideways drill motion in the material. Continuous motion (each move starting where the
   * previous one ended, with or without a deeper plunge in between) is one slot; `b` is the point
   * of the path farthest from its start.
   */
  addSlotCut(a: Vec3, b: Vec3, tool: number, atMs?: number): void {
    const near = (p: { x: number; y: number }, q: { x: number; y: number }) => Math.hypot(p.x - q.x, p.y - q.y) < 0.01;
    // The plunge that started (or deepened) this slot was not a hole.
    const last = this.drillHits.at(-1);
    if (last && last.tool === tool && near(last, a)) this.drillHits.pop();
    const prev = this.slotCuts.at(-1);
    if (prev && prev.tool === tool && near(prev.last, a)) {
      if (Math.hypot(b.x - prev.a.x, b.y - prev.a.y) > Math.hypot(prev.b.x - prev.a.x, prev.b.y - prev.a.y)) prev.b = { x: b.x, y: b.y };
      prev.last = { x: b.x, y: b.y };
      return;
    }
    this.slotCuts.push({ a: { x: a.x, y: a.y }, b: { x: b.x, y: b.y }, last: { x: b.x, y: b.y }, tool, ...(atMs !== undefined ? { atMs } : {}) });
  }

  depthFor(tool: number): DepthRecord {
    let d = this.depth.get(tool);
    if (!d) {
      d = { lateral: new RunningStats(), plunge: new RunningStats(), surface: new RunningStats(), cutLength: 0 };
      this.depth.set(tool, d);
    }
    return d;
  }

  totalTimeMs(): number {
    return Object.values(this.time).reduce((a, b) => a + (b ?? 0), 0);
  }

  errors(): TraceEvent[] {
    return this.events.filter((e) => e.kind === "error");
  }

  alarms(): TraceEvent[] {
    return this.events.filter((e) => e.kind === "alarm");
  }
}
