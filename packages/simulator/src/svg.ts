/**
 * Top-down SVG render of a simulated job, in work coordinates (board lower-left = 0,0).
 * Cuts are stroked at the real tool diameter and coloured per tool, rapids are dashed, drill
 * hits are filled circles, probe hits are marked (autolevel points coloured by measured height),
 * with optional copper / board-outline overlays from CAM, a legend, a title and a scale bar.
 */
import type { Vec3 } from "@fab-mill/protocol";
import type { JobSummary } from "./summary";
import type { TraceRecorder } from "./trace";

export interface Point {
  x: number;
  y: number;
}

export interface OverlayPolygon {
  outer: Point[];
  holes: Point[][];
}

export interface SvgOptions {
  title?: string;
  subtitle?: string;
  /** Pixel width of the drawing area (the SVG scales; this sets stroke/text proportions). */
  widthPx?: number;
  /** Copper geometry (work coords) drawn under the toolpaths. */
  copper?: OverlayPolygon[];
  /** Board outline (work coords). */
  outline?: OverlayPolygon[];
  summary?: JobSummary;
  /** Extra legend lines. */
  notes?: string[];
}

const TOOL_COLORS = ["#22d3ee", "#f472b6", "#facc15", "#a78bfa", "#fb923c", "#4ade80", "#60a5fa"];

export function toolColor(tool: number): string {
  return TOOL_COLORS[(Math.max(1, tool) - 1) % TOOL_COLORS.length]!;
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function renderTraceSvg(rec: TraceRecorder, opts: SvgOptions = {}): string {
  const off: Vec3 = rec.workOffset ?? { x: 0, y: 0, z: 0 };
  const W = (p: { x: number; y: number }): Point => ({ x: p.x - off.x, y: p.y - off.y });

  // ---- content bounds: cuts, job probes and overlays (not the tool rack / setter) ----
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const add = (p: Point, r = 0) => {
    minX = Math.min(minX, p.x - r);
    minY = Math.min(minY, p.y - r);
    maxX = Math.max(maxX, p.x + r);
    maxY = Math.max(maxY, p.y + r);
  };
  for (const s of rec.segments) {
    if (!s.cutting) continue;
    const r = (rec.tools.get(s.tool)?.diameter ?? 0.2) / 2;
    add(W(s.a), r);
    add(W(s.b), r);
  }
  for (const p of rec.probes) if (p.kind !== "setter") add(W(p));
  for (const poly of [...(opts.outline ?? []), ...(opts.copper ?? [])]) for (const p of poly.outer) add(p);
  if (!Number.isFinite(minX)) {
    minX = minY = 0;
    maxX = maxY = 10;
  }
  const margin = Math.max(3, 0.06 * Math.max(maxX - minX, maxY - minY));
  minX -= margin;
  minY -= margin;
  maxX += margin;
  maxY += margin;

  const drawW = opts.widthPx ?? 1600;
  const scale = drawW / (maxX - minX);
  const drawH = (maxY - minY) * scale;
  const header = 96;
  const legendW = 470;
  const totalW = drawW + legendW;
  const totalH = Math.max(header + drawH + 40, header + 640);
  const X = (x: number) => ((x - minX) * scale).toFixed(2);
  const Y = (y: number) => (header + (maxY - y) * scale).toFixed(2);
  const px = (mm: number) => (mm * scale).toFixed(2);

  const out: string[] = [];
  out.push(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${totalW}" height="${Math.round(totalH)}" viewBox="0 0 ${totalW} ${Math.round(totalH)}" font-family="Inter, Helvetica, Arial, sans-serif">`,
    `<defs><clipPath id="area"><rect x="0" y="${header}" width="${drawW}" height="${drawH.toFixed(2)}"/></clipPath>`,
    `<pattern id="grid" width="${px(5)}" height="${px(5)}" patternUnits="userSpaceOnUse" x="${X(0)}" y="${Y(0)}"><path d="M ${px(5)} 0 L 0 0 0 ${px(5)}" fill="none" stroke="#1f2a37" stroke-width="1"/></pattern></defs>`,
    `<rect width="100%" height="100%" fill="#0b1118"/>`,
    `<rect x="0" y="${header}" width="${drawW}" height="${drawH.toFixed(2)}" fill="url(#grid)"/>`,
  );
  // ---- title ----
  out.push(
    `<text x="24" y="42" fill="#e6edf3" font-size="28" font-weight="700">${esc(opts.title ?? "fab_mill simulated job")}</text>`,
    `<text x="24" y="74" fill="#8b949e" font-size="16">${esc(opts.subtitle ?? "")}</text>`,
  );
  out.push(`<g clip-path="url(#area)">`);

  // ---- overlays ----
  const ring = (pts: Point[]) =>
    pts.length ? `M${pts.map((p) => `${X(p.x)} ${Y(p.y)}`).join("L")}Z` : "";
  if (opts.outline?.length) {
    const d = opts.outline.map((p) => ring(p.outer) + p.holes.map(ring).join("")).join("");
    out.push(`<path d="${d}" fill="#14532d" fill-opacity="0.55" fill-rule="evenodd" stroke="none"/>`);
  }
  if (opts.copper?.length) {
    const d = opts.copper.map((p) => ring(p.outer) + p.holes.map(ring).join("")).join("");
    out.push(`<path d="${d}" fill="#c47b3a" fill-opacity="0.42" fill-rule="evenodd" stroke="#e0a370" stroke-opacity="0.5" stroke-width="0.6"/>`);
  }

  // ---- rapids (dashed) ----
  const rapid: string[] = [];
  for (const s of rec.segments) {
    if (!s.rapid || s.category === "toolchange" || s.category === "homing") continue;
    const a = W(s.a);
    const b = W(s.b);
    if (Math.hypot(a.x - b.x, a.y - b.y) < 1e-6) continue;
    rapid.push(`M${X(a.x)} ${Y(a.y)}L${X(b.x)} ${Y(b.y)}`);
  }
  if (rapid.length) {
    out.push(`<path d="${rapid.join("")}" fill="none" stroke="#94a3b8" stroke-opacity="0.55" stroke-width="1" stroke-dasharray="5 4"/>`);
  }

  // ---- cuts: one path per tool, consecutive segments joined ----
  const byTool = new Map<number, string[]>();
  const lastEnd = new Map<number, Point>();
  for (const s of rec.segments) {
    if (!s.cutting) continue;
    const a = W(s.a);
    const b = W(s.b);
    if (Math.hypot(a.x - b.x, a.y - b.y) < 1e-9) continue; // plunges drawn as hits
    const parts = byTool.get(s.tool) ?? [];
    const le = lastEnd.get(s.tool);
    if (!le || Math.hypot(le.x - a.x, le.y - a.y) > 1e-6) parts.push(`M${X(a.x)} ${Y(a.y)}`);
    parts.push(`L${X(b.x)} ${Y(b.y)}`);
    lastEnd.set(s.tool, b);
    byTool.set(s.tool, parts);
  }
  for (const [tool, parts] of [...byTool].sort((a, b) => b[0] - a[0])) {
    const d = rec.tools.get(tool)?.diameter ?? 0.2;
    out.push(
      `<path d="${parts.join("")}" fill="none" stroke="${toolColor(tool)}" stroke-opacity="0.9" stroke-width="${px(d)}" stroke-linecap="round" stroke-linejoin="round"/>`,
    );
  }
  // ---- drill hits ----
  for (const h of rec.drillHits) {
    const p = W(h);
    const d = rec.tools.get(h.tool)?.diameter ?? 0.3;
    out.push(
      `<circle cx="${X(p.x)}" cy="${Y(p.y)}" r="${(Math.max(d / 2, 0.12) * scale).toFixed(2)}" fill="${toolColor(h.tool)}" stroke="#0b1118" stroke-width="1.2"/>`,
    );
  }
  // ---- probes ----
  const grid = rec.probes.filter((p) => p.kind === "grid");
  const zs = grid.map((p) => p.z);
  const zMin = Math.min(...zs);
  const zMax = Math.max(...zs);
  for (const p of rec.probes) {
    if (p.kind === "setter") continue;
    const q = W(p);
    const cx = X(q.x);
    const cy = Y(q.y);
    if (p.kind === "grid") {
      const t = zMax > zMin ? (p.z - zMin) / (zMax - zMin) : 0.5;
      const col = heat(t);
      out.push(
        `<g><circle cx="${cx}" cy="${cy}" r="9" fill="none" stroke="${col}" stroke-width="2.5"/>` +
          `<path d="M${Number(cx) - 13} ${cy}h26M${cx} ${Number(cy) - 13}v26" stroke="${col}" stroke-width="1.5"/></g>`,
      );
    } else {
      out.push(
        `<rect x="${Number(cx) - 8}" y="${Number(cy) - 8}" width="16" height="16" transform="rotate(45 ${cx} ${cy})" fill="none" stroke="#f0abfc" stroke-width="2.5"/>`,
      );
    }
  }
  out.push(`</g>`);
  // frame
  out.push(`<rect x="0.5" y="${header}" width="${drawW - 1}" height="${drawH.toFixed(2)}" fill="none" stroke="#30363d"/>`);
  // work origin marker
  if (0 >= minX && 0 <= maxX && 0 >= minY && 0 <= maxY) {
    out.push(
      `<g stroke="#e6edf3" stroke-width="1.5"><path d="M${X(0)} ${Y(0)}h${px(3)}M${X(0)} ${Y(0)}v-${px(3)}"/></g>`,
      `<text x="${Number(X(0)) + 6}" y="${Number(Y(0)) + 18}" fill="#e6edf3" font-size="13">0,0</text>`,
    );
  }
  // scale bar: 10 mm
  const sbY = header + drawH - 18;
  out.push(
    `<g><path d="M24 ${sbY.toFixed(1)}h${px(10)}" stroke="#e6edf3" stroke-width="3"/>`,
    `<text x="24" y="${(sbY - 8).toFixed(1)}" fill="#e6edf3" font-size="13">10 mm</text></g>`,
  );

  // ---- legend ----
  const lx = drawW + 28;
  let ly = header + 10;
  const line = (text: string, color = "#c9d1d9", size = 15, weight = 400) => {
    out.push(`<text x="${lx}" y="${ly}" fill="${color}" font-size="${size}" font-weight="${weight}">${esc(text)}</text>`);
    ly += size + 9;
  };
  line("Legend", "#e6edf3", 18, 700);
  const toolNums = [...new Set([...byTool.keys(), ...rec.drillHits.map((h) => h.tool)])].sort((a, b) => a - b);
  for (const t of toolNums) {
    const meta = rec.tools.get(t);
    const len = rec.depth.get(t)?.cutLength ?? 0;
    const hits = rec.drillHits.filter((h) => h.tool === t).length;
    out.push(`<rect x="${lx}" y="${ly - 13}" width="28" height="12" rx="3" fill="${toolColor(t)}"/>`);
    const what = hits > 0 && len < 1e-6 ? `${hits} holes` : `${len.toFixed(0)} mm cut`;
    out.push(
      `<text x="${lx + 38}" y="${ly}" fill="#c9d1d9" font-size="15">${esc(`T${t} ${meta?.name ?? ""} (⌀${meta?.diameter ?? "?"} mm) · ${what}`)}</text>`,
    );
    ly += 24;
  }
  out.push(`<path d="M${lx} ${ly - 6}h28" stroke="#94a3b8" stroke-width="1.5" stroke-dasharray="5 4"/>`);
  out.push(`<text x="${lx + 38}" y="${ly}" fill="#c9d1d9" font-size="15">rapid move (G0)</text>`);
  ly += 24;
  out.push(`<circle cx="${lx + 14}" cy="${ly - 6}" r="7" fill="none" stroke="${heat(0.5)}" stroke-width="2.5"/>`);
  out.push(
    `<text x="${lx + 38}" y="${ly}" fill="#c9d1d9" font-size="15">${esc(`autolevel probe (${grid.length} pts, colour = height)`)}</text>`,
  );
  ly += 24;
  if (grid.length) {
    const span = (zMax - zMin) * 1000;
    out.push(`<defs><linearGradient id="heat"><stop offset="0" stop-color="${heat(0)}"/><stop offset="0.5" stop-color="${heat(0.5)}"/><stop offset="1" stop-color="${heat(1)}"/></linearGradient></defs>`);
    out.push(`<rect x="${lx + 38}" y="${ly - 12}" width="160" height="10" fill="url(#heat)"/>`);
    out.push(`<text x="${lx + 206}" y="${ly - 2}" fill="#8b949e" font-size="13">${esc(`low → high: ${span.toFixed(0)} µm span`)}</text>`);
    ly += 22;
  }
  out.push(`<rect x="${lx + 7}" y="${ly - 13}" width="13" height="13" transform="rotate(45 ${lx + 14} ${ly - 6})" fill="none" stroke="#f0abfc" stroke-width="2.5"/>`);
  out.push(`<text x="${lx + 38}" y="${ly}" fill="#c9d1d9" font-size="15">surface probe (Z zero)</text>`);
  ly += 24;
  if (opts.copper?.length) {
    out.push(`<rect x="${lx}" y="${ly - 13}" width="28" height="12" fill="#c47b3a" fill-opacity="0.6"/>`);
    out.push(`<text x="${lx + 38}" y="${ly}" fill="#c9d1d9" font-size="15">copper (from Gerber)</text>`);
    ly += 24;
  }
  if (opts.outline?.length) {
    out.push(`<rect x="${lx}" y="${ly - 13}" width="28" height="12" fill="#14532d"/>`);
    out.push(`<text x="${lx + 38}" y="${ly}" fill="#c9d1d9" font-size="15">board (Edge.Cuts)</text>`);
    ly += 24;
  }
  const s = opts.summary;
  if (s) {
    ly += 12;
    line("Job", "#e6edf3", 18, 700);
    const b = s.bounds.cutsWork;
    if (b) line(`cut bounds ${b.minX.toFixed(2)},${b.minY.toFixed(2)} → ${b.maxX.toFixed(2)},${b.maxY.toFixed(2)} mm`);
    line(`simulated time ${fmtDuration(s.time.totalS)} · ${s.toolChanges.length} tool changes`);
    for (const t of s.tools) {
      if (!t.lateralDepthMm) continue;
      line(`T${t.number} depth ${(t.lateralDepthMm.min * 1000).toFixed(1)}–${(t.lateralDepthMm.max * 1000).toFixed(1)} µm below warped surface`);
    }
    if (s.autolevel.surfaceRangeMm !== null) line(`board warp under grid ${(s.autolevel.surfaceRangeMm * 1000).toFixed(0)} µm (compensated)`);
    line(`errors ${s.errors.length} · alarms ${s.alarms.length} · warnings ${s.warnings.length}`, s.ok ? "#7ee787" : "#ff7b72");
  }
  for (const n of opts.notes ?? []) line(n, "#8b949e", 13);
  out.push(`<text x="${lx}" y="${Math.round(totalH) - 18}" fill="#484f58" font-size="12">rendered by @fab-mill/simulator</text>`);
  out.push(`</svg>`);
  return out.join("\n");
}

/** Blue → teal → yellow → red. */
function heat(t: number): string {
  const stops = [
    [59, 130, 246],
    [45, 212, 191],
    [250, 204, 21],
    [239, 68, 68],
  ];
  const x = Math.min(1, Math.max(0, t)) * (stops.length - 1);
  const i = Math.min(stops.length - 2, Math.floor(x));
  const f = x - i;
  const c = stops[i]!.map((v, k) => Math.round(v + (stops[i + 1]![k]! - v) * f));
  return `rgb(${c.join(",")})`;
}

export function fmtDuration(s: number): string {
  const m = Math.floor(s / 60);
  const sec = Math.round(s - m * 60);
  return m > 0 ? `${m} min ${sec} s` : `${s.toFixed(1)} s`;
}
