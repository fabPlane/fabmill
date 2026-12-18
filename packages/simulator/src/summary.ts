/** summary.json: a machine-readable account of a simulated job. */
import type { Vec3 } from "@fab-mill/protocol";
import type { VirtualMachine } from "./machine";
import type { TimeCategory } from "./motion";
import { RunningStats, type TraceRecorder } from "./trace";

export interface Bounds2 {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export interface JobSummary {
  preset: string;
  source?: string;
  ok: boolean;
  finalState: string;
  lines: { total: number; processed: number };
  bounds: { cutsWork: Bounds2 | null; cutsMachine: Bounds2 | null; allMachine: Bounds2 | null; minCutZWork: number | null };
  travelMm: { rapid: number; cut: number; plunge: number; other: number; total: number };
  time: { totalS: number; byCategoryS: Partial<Record<TimeCategory, number>> };
  toolChanges: Array<{ from: number; to: number; tloMm: number | null; atS: number }>;
  /** Tool changes done by the operator (tools outside the ATC rack). */
  manualToolChanges: number;
  tools: Array<{
    number: number;
    name: string;
    kind: string;
    diameterMm: number;
    cutLengthMm: number;
    drillHits: number;
    /** G85 slots milled with this (drill) tool. */
    slots: number;
    lateralDepthMm: ReturnType<import("./trace").RunningStats["toJSON"]>;
    plungeDepthMm: ReturnType<import("./trace").RunningStats["toJSON"]>;
    surfaceUnderCutsMm: { min: number; max: number; range: number } | null;
  }>;
  probing: { surface: number; grid: number; setter: number };
  autolevel: {
    active: boolean;
    grid: { nx: number; ny: number; stepX: number; stepY: number } | null;
    surfaceRangeMm: number | null;
  };
  warpMm: { stockPeakToPeak: number };
  workOffset: Vec3 | null;
  errors: Array<{ code?: number; text: string; line?: string }>;
  alarms: Array<{ code?: number; text: string }>;
  warnings: Array<{ text: string; count: number }>;
}

const r4 = (n: number) => Math.round(n * 1e4) / 1e4;

function grow(b: Bounds2 | null, x: number, y: number): Bounds2 {
  if (!b) return { minX: x, minY: y, maxX: x, maxY: y };
  return { minX: Math.min(b.minX, x), minY: Math.min(b.minY, y), maxX: Math.max(b.maxX, x), maxY: Math.max(b.maxY, y) };
}

function roundB(b: Bounds2 | null): Bounds2 | null {
  return b && { minX: r4(b.minX), minY: r4(b.minY), maxX: r4(b.maxX), maxY: r4(b.maxY) };
}

/** Drill tools: depth statistics over the holes only (slot pass plunges are not holes). */
function holePlungeStats(rec: TraceRecorder, tool: number, kind: string | undefined) {
  if (kind !== "drill") return null;
  const s = new RunningStats();
  for (const h of rec.drillHits) if (h.tool === tool && h.depth !== undefined) s.add(h.depth);
  return s.toJSON();
}

export function buildSummary(
  machine: VirtualMachine,
  opts: { totalLines?: number; source?: string } = {},
): JobSummary {
  const rec: TraceRecorder = machine.recorder;
  const wo = rec.workOffset ?? machine.wco();
  let cutsM: Bounds2 | null = null;
  let all: Bounds2 | null = null;
  let minCutZ: number | null = null;
  const travel = { rapid: 0, cut: 0, plunge: 0, other: 0, total: 0 };
  for (const s of rec.segments) {
    const d = Math.hypot(s.b.x - s.a.x, s.b.y - s.a.y, s.b.z - s.a.z);
    if (s.category === "rapid") travel.rapid += d;
    else if (s.category === "cut") travel.cut += d;
    else if (s.category === "plunge") travel.plunge += d;
    else travel.other += d;
    travel.total += d;
    all = grow(grow(all, s.a.x, s.a.y), s.b.x, s.b.y);
    if (s.cutting) {
      cutsM = grow(grow(cutsM, s.a.x, s.a.y), s.b.x, s.b.y);
      // Tool-tip Z in work coordinates (workOffset is tip-referenced, see machine.accountCut).
      const tip = Math.min(s.a.z, s.b.z) - (machine.toolInfo(s.tool)?.lengthOffset ?? 0) - wo.z;
      minCutZ = minCutZ === null ? tip : Math.min(minCutZ, tip);
    }
  }
  const cutsWork = cutsM && {
    minX: cutsM.minX - wo.x,
    minY: cutsM.minY - wo.y,
    maxX: cutsM.maxX - wo.x,
    maxY: cutsM.maxY - wo.y,
  };
  const byCategoryS: Partial<Record<TimeCategory, number>> = {};
  for (const [k, v] of Object.entries(rec.time)) byCategoryS[k as TimeCategory] = Math.round((v ?? 0) / 10) / 100;
  const tools: JobSummary["tools"] = [];
  const toolNums = new Set<number>([...rec.depth.keys(), ...rec.toolChanges.map((t) => t.to).filter((n) => n > 0)]);
  for (const n of [...toolNums].sort((a, b) => a - b)) {
    const meta = rec.tools.get(n);
    const d = rec.depth.get(n);
    const surf = d?.surface.toJSON();
    tools.push({
      number: n,
      name: meta?.name ?? `T${n}`,
      kind: meta?.kind ?? "unknown",
      diameterMm: meta?.diameter ?? 0,
      cutLengthMm: r4(d?.cutLength ?? 0),
      drillHits: rec.drillHits.filter((h) => h.tool === n).length,
      slots: rec.slotCuts.filter((c) => c.tool === n).length,
      lateralDepthMm: d?.lateral.toJSON() ?? null,
      plungeDepthMm: holePlungeStats(rec, n, meta?.kind) ?? d?.plunge.toJSON() ?? null,
      surfaceUnderCutsMm: surf ? { min: surf.min, max: surf.max, range: r4(surf.max - surf.min) } : null,
    });
  }
  const hm = rec.heightMap;
  const errors = rec.errors().map((e) => ({ ...(e.code !== undefined ? { code: e.code } : {}), text: e.text, ...(e.line ? { line: e.line } : {}) }));
  const alarms = rec.alarms().map((e) => ({ ...(e.code !== undefined ? { code: e.code } : {}), text: e.text }));
  return {
    preset: machine.preset.id,
    ...(opts.source ? { source: opts.source } : {}),
    ok: errors.length === 0 && alarms.length === 0,
    finalState: machine.stateName(),
    lines: { total: opts.totalLines ?? rec.linesProcessed, processed: rec.linesProcessed },
    bounds: {
      cutsWork: roundB(cutsWork),
      cutsMachine: roundB(cutsM),
      allMachine: roundB(all),
      minCutZWork: minCutZ === null ? null : r4(minCutZ),
    },
    travelMm: {
      rapid: r4(travel.rapid),
      cut: r4(travel.cut),
      plunge: r4(travel.plunge),
      other: r4(travel.other),
      total: r4(travel.total),
    },
    time: { totalS: Math.round(rec.totalTimeMs() / 10) / 100, byCategoryS },
    toolChanges: rec.toolChanges.map((t) => ({ from: t.from, to: t.to, tloMm: t.tlo === null ? null : r4(t.tlo), atS: Math.round(t.atMs / 100) / 10 })),
    manualToolChanges: rec.manualToolChanges,
    tools,
    probing: {
      surface: rec.probes.filter((p) => p.kind === "surface").length,
      grid: rec.probes.filter((p) => p.kind === "grid").length,
      setter: rec.probes.filter((p) => p.kind === "setter").length,
    },
    autolevel: {
      active: machine.comp !== null,
      grid: hm ? { nx: hm.nx, ny: hm.ny, stepX: r4(hm.stepX), stepY: r4(hm.stepY) } : null,
      surfaceRangeMm: hm ? r4(Math.max(...hm.values) - Math.min(...hm.values)) : null,
    },
    warpMm: { stockPeakToPeak: machine.preset.stock.warp },
    workOffset: rec.workOffset && { x: r4(rec.workOffset.x), y: r4(rec.workOffset.y), z: r4(rec.workOffset.z) },
    errors,
    alarms,
    warnings: [...rec.warnings].map(([text, count]) => ({ text, count })),
  };
}
