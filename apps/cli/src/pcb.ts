/**
 * `fab-mill pcb`: the whole pipeline in one command.
 * Gerber copper + Edge.Cuts + Excellon (PTH and NPTH, repeat --drill) → CAM (isolation, drills,
 * G85 slots, outline, autolevel program, rack-aware tool plan, clearance check) → job.gcode →
 * stateful simulator (board placed on the virtual stock, warped board, probing, G32 autolevel,
 * ATC + manual tool changes) → trace.svg (+ trace.png when @resvg/resvg-js is available) +
 * summary.json + a terminal summary.
 */
import { mkdirSync } from "node:fs";
import { basename, join } from "node:path";
import type { PcbCamOptionsInput } from "@fab-mill/cam";
import { defaultJobName, runPcbPipeline, type PcbPipelineResult } from "@fab-mill/pipeline";
import { formatSummary } from "@fab-mill/simulator";

export interface PcbFlags {
  copper?: string;
  edge?: string;
  drill?: string | string[];
  preset?: string;
  out?: string;
  name?: string;
  "tool-diameter"?: string;
  passes?: string;
  depth?: string;
  "outline-tool"?: string;
  "no-tabs"?: boolean;
  "no-autolevel"?: boolean;
  dialect?: string;
  png?: boolean;
}

export async function pcbCommand(flags: PcbFlags): Promise<number> {
  if (!flags.copper) throw new Error("pcb needs --copper <F_Cu.gtl> (and usually --edge and --drill)");
  const presetId = flags.preset ?? "fabmill-v1";
  const out = flags.out ?? "traces/pcb";
  const name = flags.name ?? defaultJobName(flags.copper);
  const drillPaths = flags.drill === undefined ? [] : Array.isArray(flags.drill) ? flags.drill : [flags.drill];
  const read = (p?: string) => (p ? Bun.file(p).text() : Promise.resolve(undefined));
  const [copper, edge, ...drillTexts] = await Promise.all([read(flags.copper), read(flags.edge), ...drillPaths.map(read)]);
  const cam: PcbCamOptionsInput = {
    ...(flags.dialect === "carvera" || flags.dialect === "grbl" ? { dialect: flags.dialect } : {}),
    isolation: {
      ...(flags["tool-diameter"] ? { toolDiameter: Number(flags["tool-diameter"]) } : {}),
      ...(flags.passes ? { passes: Number(flags.passes) } : {}),
      ...(flags.depth ? { depth: Number(flags.depth) } : {}),
    },
    outline: {
      ...(flags["outline-tool"] ? { toolDiameter: Number(flags["outline-tool"]) } : {}),
      ...(flags["no-tabs"] ? { tabs: null } : {}),
    },
    ...(flags["no-autolevel"] ? { autolevel: { enabled: false } } : {}),
  };
  const r = runPcbPipeline({
    copper: copper!,
    ...(edge ? { edge } : {}),
    drills: drillPaths.map((p, i) => ({ name: basename(p), text: drillTexts[i]! })),
    preset: presetId,
    name,
    cam,
    source: join(out, "job.gcode"),
  });
  mkdirSync(out, { recursive: true });
  await Bun.write(join(out, "job.gcode"), r.cam.gcode.join("\n") + "\n");
  await Bun.write(join(out, "trace.svg"), r.sim.svg);
  await Bun.write(join(out, "summary.json"), JSON.stringify(r.summary, null, 2));
  let png: string | null = null;
  if (flags.png) png = await writePng(r.sim.svg, join(out, "trace.png"));

  console.log(formatPipelineReport(r));
  console.log(`  wrote        ${join(out, "job.gcode")}, ${join(out, "trace.svg")}, ${join(out, "summary.json")}${png ? ", " + png : ""}`);
  return r.sim.summary.ok && r.checks.cutsInsideBoardPlusToolRadius ? 0 : 2;
}

/** Terminal report of a pipeline run (board, placement, CAM, tool plan, DFM, simulation). */
export function formatPipelineReport(r: PcbPipelineResult): string {
  const { cam, sim, placement: pl } = r;
  const b = cam.board;
  const tp = cam.toolPlan;
  const lines = [
    `fab_mill pcb — ${r.name}`,
    `  board        ${b.width.toFixed(2)} × ${b.height.toFixed(2)} mm (Gerber offset ${b.sourceOffset.x}, ${b.sourceOffset.y} → work 0,0)`,
    `  placement    work origin X ${pl.workOrigin.x} Y ${pl.workOrigin.y} on ${pl.stock.width} × ${pl.stock.height} mm stock at (${pl.stock.origin.x}, ${pl.stock.origin.y})${pl.fits ? "" : " — DOES NOT FIT"}${pl.notes.length ? ` · ${pl.notes.join("; ")}` : ""}`,
    `  CAM          ${cam.stats.copperPolygons} copper polygons → ${cam.stats.isolationPaths} isolation paths (${cam.stats.isolationLengthMm.toFixed(0)} mm), ${cam.stats.drillHits} drill hits + ${cam.stats.slots} G85 slots in ${cam.stats.drillTools.length} bit(s), outline ${cam.stats.outlineLengthMm.toFixed(0)} mm/pass, ${cam.gcode.length} G-code lines (${r.camMs.toFixed(0)} ms)`,
    `  tool plan    ${tp.toolChanges} tools for a ${tp.atcSlots ?? "∞"}-slot rack: ${tp.atcTools} ATC + ${tp.manualTools} manual · ${tp.drillSizes} drill sizes → ${cam.stats.drillTools.length} bits${tp.consolidations.length ? ` (${tp.consolidations.join("; ")})` : ""}`,
    ...tp.entries.map(
      (e) =>
        `               T${String(e.tool).padEnd(3)} ${e.change === "manual" ? "MANUAL" : "ATC   "} ⌀${String(e.diameter).padEnd(6)} ${e.name}${e.holes ? ` · ${e.holes} holes` : ""}${e.slots ? ` · ${e.slots} slots` : ""}${e.sources && e.sources.length > 1 ? ` · from ${e.sources.map((s) => `⌀${s.diameter}${s.plated === false ? " NPTH" : ""}`).join(", ")}` : e.sources?.[0]?.plated === false ? " · NPTH" : ""}`,
    ),
  ];
  const d = cam.dfm;
  if (d) {
    lines.push(
      `  clearance    min copper gap ${d.minClearance === null ? "n/a" : `${d.minClearance.toFixed(3)} mm`} vs ⌀${d.toolDiameter} mm isolation tool: ${d.violations} gap(s) too narrow to isolate, ${d.marginal} marginal (< ${d.warnBelow} mm)`,
    );
    for (const f of d.findings.slice(0, 5))
      lines.push(`               ${f.severity.toUpperCase().padEnd(7)} gap ${f.gap.toFixed(3)} mm at X ${f.at.x.toFixed(2)} Y ${f.at.y.toFixed(2)}`);
  }
  lines.push(`  simulator    ${r.preset.id}, warped stock (${r.preset.stock.warp} mm peak-to-peak), ${sim.realMs.toFixed(0)} ms real time`);
  const extra = [`  bounds check cuts within board ± ${r.checks.outlineToolRadius} mm tool radius: ${r.checks.cutsInsideBoardPlusToolRadius ? "yes" : "NO"}`];
  if (sim.summary.manualToolChanges) extra.push(`  manual       ${sim.summary.manualToolChanges} operator tool change(s)`);
  lines.push(formatSummary(sim.summary, extra));
  for (const w of cam.warnings) lines.push(`  cam warning  ${w}`);
  return lines.join("\n");
}

/** Optional PNG via @resvg/resvg-js (a dev dependency); returns null when unavailable. */
export async function writePng(svg: string, path: string, width = 2400): Promise<string | null> {
  try {
    const { Resvg } = await import("@resvg/resvg-js");
    const png = new Resvg(svg, { fitTo: { mode: "width", value: width }, font: { loadSystemFonts: true } }).render().asPng();
    await Bun.write(path, png);
    return path;
  } catch {
    return null;
  }
}
