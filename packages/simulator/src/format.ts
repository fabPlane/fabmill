/** Human-readable job summary for terminals (shared by the simulator CLI and apps/cli). */
import type { JobSummary } from "./summary";
import { fmtDuration } from "./svg";

export function formatSummary(s: JobSummary, extra: string[] = []): string {
  const out: string[] = [];
  const b = s.bounds.cutsWork;
  out.push(`  result       ${s.ok ? "OK" : "FAILED"} (final state ${s.finalState}, ${s.lines.processed}/${s.lines.total} lines)`);
  out.push(...extra);
  if (b) {
    out.push(`  cut bounds   X ${b.minX.toFixed(3)} … ${b.maxX.toFixed(3)}  Y ${b.minY.toFixed(3)} … ${b.maxY.toFixed(3)} mm (work)`);
  }
  if (s.bounds.minCutZWork !== null) out.push(`  deepest tip  Z ${s.bounds.minCutZWork.toFixed(3)} mm (work)`);
  out.push(`  travel       ${s.travelMm.cut.toFixed(0)} mm cutting, ${s.travelMm.rapid.toFixed(0)} mm rapid, ${s.travelMm.plunge.toFixed(0)} mm plunge`);
  out.push(`  sim time     ${fmtDuration(s.time.totalS)} total`);
  const cats = Object.entries(s.time.byCategoryS).sort((a, b) => (b[1] ?? 0) - (a[1] ?? 0));
  for (const [k, v] of cats) out.push(`               ${k.padEnd(11)} ${fmtDuration(v ?? 0)}`);
  out.push(`  tool changes ${s.toolChanges.length}${s.toolChanges.length ? "  (" + s.toolChanges.map((t) => `T${t.to}${t.tloMm !== null ? ` TLO ${t.tloMm.toFixed(3)}` : ""}`).join(", ") + ")" : ""}`);
  for (const t of s.tools) {
    const parts = [`T${t.number} ${t.name} ⌀${t.diameterMm}`];
    if (t.cutLengthMm > 0) parts.push(`${t.cutLengthMm.toFixed(0)} mm cut`);
    if (t.drillHits) parts.push(`${t.drillHits} hits`);
    if (t.slots) parts.push(`${t.slots} slots`);
    if (t.lateralDepthMm && t.kind === "drill" && t.plungeDepthMm) {
      parts.push(`plunge ${t.plungeDepthMm.mean.toFixed(3)} mm below surface`);
    } else if (t.lateralDepthMm) {
      const d = t.lateralDepthMm;
      parts.push(`depth ${(d.mean * 1000).toFixed(1)} µm mean [${(d.min * 1000).toFixed(1)}…${(d.max * 1000).toFixed(1)}] σ ${(d.std * 1000).toFixed(1)} µm`);
    } else if (t.plungeDepthMm) {
      parts.push(`plunge ${t.plungeDepthMm.mean.toFixed(3)} mm below surface`);
    }
    if (t.surfaceUnderCutsMm) parts.push(`surface varied ${(t.surfaceUnderCutsMm.range * 1000).toFixed(0)} µm`);
    out.push(`  tool         ${parts.join(" · ")}`);
  }
  out.push(`  probing      ${s.probing.surface} surface, ${s.probing.grid} grid, ${s.probing.setter} tool-setter`);
  if (s.autolevel.grid) {
    const g = s.autolevel.grid;
    out.push(`  autolevel    ${g.nx}×${g.ny} grid (${g.stepX.toFixed(2)} × ${g.stepY.toFixed(2)} mm), measured surface range ${((s.autolevel.surfaceRangeMm ?? 0) * 1000).toFixed(0)} µm, compensation ${s.autolevel.active ? "on" : "off"}`);
  }
  out.push(`  errors       ${s.errors.length}${s.errors.length ? "  " + s.errors.slice(0, 3).map((e) => `[${e.code}] ${e.text} (${e.line ?? ""})`).join("; ") : ""}`);
  out.push(`  alarms       ${s.alarms.length}${s.alarms.length ? "  " + s.alarms.map((a) => `[${a.code}] ${a.text}`).join("; ") : ""}`);
  out.push(`  warnings     ${s.warnings.length}${s.warnings.length ? "  " + s.warnings.map((w) => `${w.text} ×${w.count}`).join("; ") : ""}`);
  return out.join("\n");
}
