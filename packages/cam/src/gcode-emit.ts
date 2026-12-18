/**
 * The G-code sections shared by the PCB and drill-only programs. The exact sequence (header
 * comments, homing, probe, G32 autolevel, tool blocks, vacuum codes) is a contract with the
 * simulator, so keep changes here deliberate.
 */
import type { Path, Point2, Tool } from "@fab-mill/protocol";
import { fmt, type GcodeProgram } from "./gcode-program";
import type { PcbCamOptions } from "./options";
import { tabIntervals, walkLoopWithTabs } from "./toolpaths";
import { polylineLength } from "./geometry";

export interface AutolevelGrid {
  x0: number;
  y0: number;
  width: number;
  height: number;
  nx: number;
  ny: number;
  spacingX: number;
  spacingY: number;
}

/** Probe grid over a width x height board, inset from the edges, ~`spacing` mm between points. */
export function autolevelGrid(
  width: number,
  height: number,
  spacing: number,
  inset: number,
): AutolevelGrid {
  const ix = Math.min(inset, width / 4);
  const iy = Math.min(inset, height / 4);
  const w = Math.max(0, width - 2 * ix);
  const h = Math.max(0, height - 2 * iy);
  const nx = Math.max(2, Math.ceil(w / spacing) + 1);
  const ny = Math.max(2, Math.ceil(h / spacing) + 1);
  return {
    x0: ix,
    y0: iy,
    width: w,
    height: h,
    nx,
    ny,
    spacingX: w / (nx - 1),
    spacingY: h / (ny - 1),
  };
}

function toolLabel(t: Tool): string {
  const kind = t.kind === "vbit" ? "VBIT" : t.kind === "drill" ? "DRILL" : "ENDMILL";
  const manual = t.change === "manual" ? "MANUAL " : "";
  return `(TOOL T${t.number} D${fmt(t.diameter)} ${kind} ${manual}${(t.name ?? "").replace(/[()]/g, "_")})`;
}

export function emitPreamble(
  prog: GcodeProgram,
  o: PcbCamOptions,
  tools: readonly Tool[],
  board: { width: number; height: number },
): void {
  prog.comment(`fab_mill cam: ${o.name}`);
  for (const t of tools) prog.raw(toolLabel(t));
  prog.raw(`(BOARD W${board.width.toFixed(3)} H${board.height.toFixed(3)})`);
  prog.raw("G21 G90 G94 G17", "$H");
  const wo = o.workOrigin;
  if (wo) {
    const z = wo.z !== undefined ? ` Z${fmt(wo.z)}` : "";
    prog.raw(`G10 L2 P1 X${fmt(wo.x)} Y${fmt(wo.y)}${z}`);
  }
  prog.raw("G54");
}

/** First tool, surface probe (sets work Z0) and optional G32 grid. */
export function emitProbe(
  prog: GcodeProgram,
  o: PcbCamOptions,
  firstTool: number,
  at: Point2,
  grid: AutolevelGrid | null,
): void {
  prog.toolChange(firstTool);
  prog.rapid({ z: o.clearanceZ });
  prog.rapid({ x: at.x, y: at.y });
  prog.probeZ(o.probe.z, o.probe.feed);
  prog.raw("G10 L20 P1 Z0");
  prog.rapid({ z: o.safeZ });
  if (grid) {
    prog.raw(
      `G32 X${fmt(grid.x0)} Y${fmt(grid.y0)} A${fmt(grid.width)} B${fmt(grid.height)} I${grid.nx} J${grid.ny} H${fmt(o.safeZ)} F${fmt(o.autolevel.feed)}`,
    );
    prog.resetFeed();
  }
}

export function vacuumOn(o: PcbCamOptions): string | null {
  if (!o.vacuum) return null;
  return o.dialect === "carvera" ? "M801" : "M8";
}

export function vacuumOff(o: PcbCamOptions): string | null {
  if (!o.vacuum) return null;
  return o.dialect === "carvera" ? "M802" : "M9";
}

/** Retract to clearance, change tool, start spindle. */
export function emitToolBlockStart(
  prog: GcodeProgram,
  o: PcbCamOptions,
  tool: number,
  rpm: number,
  manual?: string,
): void {
  prog.rapid({ z: o.clearanceZ });
  if (manual) prog.comment(`MANUAL TOOL CHANGE: ${manual}`);
  prog.toolChange(tool);
  prog.spindleOn(rpm);
}

/** Single-depth closed/open paths (isolation). Assumes the tool is at safe Z on entry. */
export function emitPaths(
  prog: GcodeProgram,
  paths: readonly Path[],
  depth: number,
  feed: number,
  plunge: number,
  safeZ: number,
): void {
  prog.rapid({ z: safeZ });
  for (const p of paths) {
    const first = p.points[0];
    if (!first) continue;
    prog.rapid({ x: first.x, y: first.y });
    prog.feed({ z: -depth }, plunge);
    for (let i = 1; i < p.points.length; i++) {
      const q = p.points[i]!;
      prog.feed({ x: q.x, y: q.y }, feed);
    }
    if (p.closed) prog.feed({ x: first.x, y: first.y }, feed);
    prog.rapid({ z: safeZ });
  }
}

export function emitDrills(
  prog: GcodeProgram,
  holes: readonly Point2[],
  depth: number,
  feed: number,
  safeZ: number,
): void {
  prog.rapid({ z: safeZ });
  for (const h of holes) {
    prog.rapid({ x: h.x, y: h.y });
    prog.feed({ z: -depth }, feed);
    prog.rapid({ z: safeZ });
  }
}

/** Depth levels (negative Z) stepping down to -depth. */
export function depthPasses(depth: number, stepDown: number): number[] {
  const n = Math.max(1, Math.ceil(depth / stepDown - 1e-9));
  const out: number[] = [];
  for (let i = 1; i <= n; i++) out.push(-Math.min(depth, Number((i * stepDown).toFixed(6))));
  return out;
}

/** Multi-pass outline loops with optional tabs on passes below the tab top. */
export function emitOutline(prog: GcodeProgram, o: PcbCamOptions, paths: readonly Path[]): void {
  const { depth, stepDown, feed, plunge, tabs, toolDiameter } = o.outline;
  const passes = depthPasses(depth, stepDown);
  const tabZ = tabs ? -(depth - tabs.height) : null;
  prog.rapid({ z: o.safeZ });
  for (const p of paths) {
    const first = p.points[0];
    if (!first || !p.closed) continue;
    const intervals = tabs
      ? tabIntervals(polylineLength(p.points, true), tabs.count, tabs.width, toolDiameter)
      : [];
    prog.rapid({ x: first.x, y: first.y });
    for (const z of passes) {
      prog.feed({ z }, plunge);
      const useTabs = tabZ !== null && z < tabZ - 1e-9;
      let prev = { x: first.x, y: first.y, z };
      for (const m of walkLoopWithTabs(p.points, z, useTabs ? tabZ : null, intervals)) {
        const moved = Math.abs(m.x - prev.x) > 1e-9 || Math.abs(m.y - prev.y) > 1e-9;
        if (!moved) prog.feed({ z: m.z }, m.z < prev.z ? plunge : feed);
        else if (m.z !== prev.z) prog.feed({ x: m.x, y: m.y, z: m.z }, feed);
        else prog.feed({ x: m.x, y: m.y }, feed);
        prev = m;
      }
    }
    prog.rapid({ z: o.safeZ });
  }
}

/**
 * G85 routed slots: linear slot milling from start to end. Each pass plunges at the current end
 * and feeds to the other end, alternating direction, stepping down to the full depth.
 */
export function emitSlots(
  prog: GcodeProgram,
  slots: readonly { a: Point2; b: Point2 }[],
  depth: number,
  stepDown: number,
  feed: number,
  plunge: number,
  safeZ: number,
): void {
  if (slots.length === 0) return;
  prog.rapid({ z: safeZ });
  for (const s of slots) {
    prog.rapid({ x: s.a.x, y: s.a.y });
    let at = s.a;
    for (const z of depthPasses(depth, stepDown)) {
      prog.feed({ z }, plunge);
      const to = at === s.a ? s.b : s.a;
      prog.feed({ x: to.x, y: to.y }, feed);
      at = to;
    }
    prog.rapid({ z: safeZ });
  }
}
