/**
 * Turns a pipeline run (CAM + simulation) into what the browser needs: a JSON view model
 * (board, copper, stock, drills, slots, tabs, probe grid, tool plan, DFM findings, summary,
 * timeline events) and a compact binary trace of every executed move for the toolpath viewer and
 * the playback scrubber. Everything is in work coordinates (board lower-left = 0,0), except the
 * trace Z which stays in machine coordinates (the viewer shows MPos).
 */
import { polylineLength, tabIntervals, type Polygon, type ToolPlan, type ClearanceReport } from "@fab-mill/cam";
import type { PcbPipelineResult, PcbPipelineSummary, ClassifiedFile } from "@fab-mill/pipeline";
import type { TimeCategory } from "@fab-mill/simulator";
import type { Point2 } from "@fab-mill/protocol";

export const CATEGORIES: TimeCategory[] = [
  "rapid",
  "cut",
  "plunge",
  "probe",
  "autolevel",
  "toolchange",
  "spindle",
  "dwell",
  "homing",
  "jog",
  "hold",
];

/** Floats per trace segment: ax ay az bx by bz t0 t1 tool flags line. */
export const SEG_STRIDE = 11;
/** flags = category index | CUTTING | RAPID */
export const FLAG_CUTTING = 16;
export const FLAG_RAPID = 32;

export interface ViewTool {
  number: number;
  name: string;
  kind: string;
  diameter: number;
  change: "atc" | "manual";
  purpose: "isolation" | "drill" | "outline";
}

export interface RunView {
  id: string;
  name: string;
  createdAt: string;
  preset: { id: string; name: string; atcSlots: number | null };
  files: ClassifiedFile[];
  notes: string[];
  board: { width: number; height: number; outline: number[][] };
  /** Copper islands: each is [outer, ...holes], rings as flat [x0, y0, x1, y1, ...]. */
  copper: number[][][];
  stock: { x: number; y: number; width: number; height: number; warpMm: number };
  /** machine = work + workOffset (XY); trace Z is machine Z. */
  workOffset: { x: number; y: number; z: number };
  tools: ViewTool[];
  drills: Array<{ x: number; y: number; tool: number; d: number; plated: boolean | null; t: number | null }>;
  slots: Array<{ ax: number; ay: number; bx: number; by: number; tool: number; d: number; t: number | null }>;
  tabs: Array<{ x: number; y: number; width: number }>;
  probes: Array<{ x: number; y: number; z: number; kind: "surface" | "grid" | "setter" }>;
  heightMap: { x0: number; y0: number; stepX: number; stepY: number; nx: number; ny: number; values: number[] } | null;
  toolPlan: ToolPlan;
  dfm: ClearanceReport | null;
  depth: DepthStats;
  summary: PcbPipelineSummary;
  timeline: {
    totalS: number;
    toolChanges: Array<{ t: number; from: number; to: number }>;
    events: Array<{ t: number; kind: string; text: string }>;
  };
  trace: { segments: number; stride: number; url: string };
  gcode: { lines: number; url: string; filename: string };
}

export interface DepthStats {
  isolation: { targetMm: number; minMm: number | null; maxMm: number | null; meanMm: number | null; stdMm: number | null };
  drill: { targetMm: number; minMm: number | null; maxMm: number | null };
  outline: { targetMm: number; minMm: number | null; maxMm: number | null };
  slot: { targetMm: number; maxMm: number | null };
  autolevel: { zMinMm: number | null; zMaxMm: number | null; rangeMm: number | null; warpModelMm: number };
}

const r4 = (n: number) => Math.round(n * 1e4) / 1e4;
const flat = (ring: readonly Point2[], dx = 0, dy = 0) => ring.flatMap((p) => [r4(p.x - dx), r4(p.y - dy)]);

export function buildRunView(
  id: string,
  r: PcbPipelineResult,
  extra: { files?: ClassifiedFile[]; notes?: string[] } = {},
): { view: RunView; trace: Float32Array } {
  const { cam, sim, placement } = r;
  const rec = sim.machine.recorder;
  const off = rec.workOffset ?? { ...sim.machine.wco() };
  const offX = off.x;
  const offY = off.y;

  // ---- binary trace ----
  const segs = rec.segments;
  const trace = new Float32Array(segs.length * SEG_STRIDE);
  segs.forEach((s, i) => {
    const o = i * SEG_STRIDE;
    trace[o] = s.a.x - offX;
    trace[o + 1] = s.a.y - offY;
    trace[o + 2] = s.a.z;
    trace[o + 3] = s.b.x - offX;
    trace[o + 4] = s.b.y - offY;
    trace[o + 5] = s.b.z;
    trace[o + 6] = s.t0 / 1000;
    trace[o + 7] = s.t1 / 1000;
    trace[o + 8] = s.tool;
    trace[o + 9] = Math.max(0, CATEGORIES.indexOf(s.category)) | (s.cutting ? FLAG_CUTTING : 0) | (s.rapid ? FLAG_RAPID : 0);
    trace[o + 10] = s.line ?? 0;
  });

  // ---- tools ----
  const tools: ViewTool[] = cam.toolPlan.entries.map((e) => ({
    number: e.tool,
    name: e.name,
    kind: e.kind,
    diameter: e.diameter,
    change: e.change,
    purpose: e.purpose,
  }));
  const diaOf = new Map(tools.map((t) => [t.number, t.diameter]));

  // ---- drills (executed hits, plating from the CAM plan) ----
  const plating = new Map<string, boolean | undefined>();
  const key = (x: number, y: number) => `${x.toFixed(2)},${y.toFixed(2)}`;
  // DrillGroup holes are in work coordinates.
  for (const g of cam.drillGroups) g.holes.forEach((h, k) => plating.set(key(h.x, h.y), g.holePlated[k]));
  const drills = rec.drillHits.map((h) => {
    const x = r4(h.x - offX);
    const y = r4(h.y - offY);
    const p = plating.get(key(x, y));
    return { x, y, tool: h.tool, d: diaOf.get(h.tool) ?? 0, plated: p === undefined ? null : p, t: h.atMs !== undefined ? r4(h.atMs / 1000) : null };
  });
  const slots = rec.slotCuts.map((c) => ({
    ax: r4(c.a.x - offX),
    ay: r4(c.a.y - offY),
    bx: r4(c.b.x - offX),
    by: r4(c.b.y - offY),
    tool: c.tool,
    d: diaOf.get(c.tool) ?? 0,
    t: c.atMs !== undefined ? r4(c.atMs / 1000) : null,
  }));

  // ---- tabs: centres along each cutout loop ----
  const tabs: RunView["tabs"] = [];
  const ot = cam.options.outline;
  const outlineOp = cam.job.operations.find((o) => o.kind === "mill" && o.purpose === "outline");
  if (ot.tabs && outlineOp && outlineOp.kind === "mill") {
    for (const p of outlineOp.paths) {
      if (!p.closed) continue;
      const L = polylineLength(p.points, true);
      for (const [s0, s1] of tabIntervals(L, ot.tabs.count, ot.tabs.width, ot.toolDiameter)) {
        tabs.push({ ...pointAt(p.points, (s0 + s1) / 2), width: ot.tabs.width });
      }
    }
  }

  // ---- probes & height map ----
  const probes = rec.probes
    .filter((p) => p.kind !== "setter")
    .map((p) => ({ x: r4(p.x - offX), y: r4(p.y - offY), z: r4(p.z), kind: p.kind }));
  const hm = rec.heightMap;
  const heightMap = hm
    ? {
        x0: r4(hm.originX - offX),
        y0: r4(hm.originY - offY),
        stepX: hm.stepX,
        stepY: hm.stepY,
        nx: hm.nx,
        ny: hm.ny,
        values: hm.values.map(r4),
      }
    : null;

  // ---- depth statistics ----
  const s = sim.summary;
  const toolSum = (n: number) => s.tools.find((t) => t.number === n);
  const iso = toolSum(1)?.lateralDepthMm ?? null;
  const drillTools = s.tools.filter((t) => t.kind === "drill");
  const plunges = drillTools.map((t) => t.plungeDepthMm).filter((p): p is NonNullable<typeof p> => !!p);
  const outl = toolSum(3)?.lateralDepthMm ?? null;
  const slotDepths = drillTools.map((t) => (t.slots ? t.lateralDepthMm : null)).filter((p): p is NonNullable<typeof p> => !!p);
  const depth: DepthStats = {
    isolation: {
      targetMm: cam.options.isolation.depth,
      minMm: iso?.min ?? null,
      maxMm: iso?.max ?? null,
      meanMm: iso?.mean ?? null,
      stdMm: iso?.std ?? null,
    },
    drill: {
      targetMm: cam.options.drill.depth,
      minMm: plunges.length ? Math.min(...plunges.map((p) => p.min)) : null,
      maxMm: plunges.length ? Math.max(...plunges.map((p) => p.max)) : null,
    },
    outline: { targetMm: cam.options.outline.depth, minMm: outl?.min ?? null, maxMm: outl?.max ?? null },
    slot: { targetMm: cam.options.drill.depth, maxMm: slotDepths.length ? Math.max(...slotDepths.map((p) => p.max)) : null },
    autolevel: {
      zMinMm: hm ? r4(Math.min(...hm.values)) : null,
      zMaxMm: hm ? r4(Math.max(...hm.values)) : null,
      rangeMm: s.autolevel.surfaceRangeMm,
      warpModelMm: placement.stock.warp,
    },
  };

  const st = placement.stock;
  const view: RunView = {
    id,
    name: r.name,
    createdAt: new Date().toISOString(),
    preset: { id: r.preset.id, name: r.preset.name, atcSlots: r.preset.atc.enabled ? r.preset.atc.slots.length : null },
    files: extra.files ?? [],
    notes: [...(extra.notes ?? []), ...placement.notes],
    board: { width: cam.board.width, height: cam.board.height, outline: polygonsToRings(cam.board.outline) },
    copper: cam.copper.map((p) => [flat(p.outer), ...p.holes.map((h) => flat(h))]),
    stock: { x: r4(st.origin.x - placement.workOrigin.x), y: r4(st.origin.y - placement.workOrigin.y), width: st.width, height: st.height, warpMm: st.warp },
    workOffset: { x: r4(off.x), y: r4(off.y), z: r4(off.z) },
    tools,
    drills,
    slots,
    tabs,
    probes,
    heightMap,
    toolPlan: cam.toolPlan,
    dfm: cam.dfm,
    depth,
    summary: r.summary,
    timeline: {
      totalS: s.time.totalS,
      toolChanges: rec.toolChanges.map((t) => ({ t: r4(t.atMs / 1000), from: t.from, to: t.to })),
      events: rec.events.map((e) => ({ t: r4(e.atMs / 1000), kind: e.kind, text: e.text })),
    },
    trace: { segments: segs.length, stride: SEG_STRIDE, url: `/api/runs/${id}/trace.bin` },
    gcode: { lines: cam.gcode.length, url: `/api/runs/${id}/job.gcode`, filename: `${safeName(r.name)}-${r.preset.id}.gcode` },
  };
  return { view, trace };
}

export function safeName(s: string): string {
  return s.replace(/[^a-z0-9._-]+/gi, "_").replace(/^_+|_+$/g, "") || "job";
}

function polygonsToRings(polys: readonly Polygon[]): number[][] {
  return polys.flatMap((p) => [flat(p.outer), ...p.holes.map((h) => flat(h))]);
}

function pointAt(points: readonly Point2[], dist: number): Point2 {
  let left = dist;
  for (let i = 0; i < points.length; i++) {
    const a = points[i]!;
    const b = points[(i + 1) % points.length]!;
    const l = Math.hypot(b.x - a.x, b.y - a.y);
    if (left <= l && l > 0) {
      const t = left / l;
      return { x: r4(a.x + (b.x - a.x) * t), y: r4(a.y + (b.y - a.y) * t) };
    }
    left -= l;
  }
  return points[0] ?? { x: 0, y: 0 };
}
