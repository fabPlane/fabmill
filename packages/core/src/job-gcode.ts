/**
 * Render a neutral Job into G-code lines for G-code controllers (Grbl/grblHAL, Carvera).
 * CAM output usually arrives as raw G-code already; this covers jobs built through the bridge.
 */
import type { Job, Operation } from "@fab-mill/protocol";
import { fmt } from "./units";

export interface JobGcodeOptions {
  dialect: "grbl" | "carvera";
}

export function jobToGcode(job: Job, opts: JobGcodeOptions): string[] {
  const out: string[] = [`(fab_mill job: ${job.name.replace(/[()]/g, "")})`];
  for (const t of job.tools) {
    out.push(`(TOOL T${t.number} D${fmt(t.diameter)} ${t.kind.toUpperCase()} ${t.name ?? ""})`.replace(" )", ")"));
  }
  out.push("G21 G90 G94 G17");
  let currentTool: number | null = null;
  const toolOf = (n: number) => job.tools.find((t) => t.number === n);
  const ensureTool = (n: number) => {
    if (currentTool === n) return;
    if (currentTool !== null) out.push("M5");
    out.push(`G0 Z${fmt(job.clearanceZ)}`, `M6 T${n}`, `G43 H${n}`);
    const rpm = toolOf(n)?.rpm;
    if (rpm) out.push(`M3 S${fmt(rpm, 0)}`);
    currentTool = n;
  };
  for (const op of job.operations) renderOp(op);
  if (currentTool !== null) out.push("M5");
  out.push(`G0 Z${fmt(job.clearanceZ)}`, opts.dialect === "carvera" ? "M2" : "M30");
  return out;

  function renderOp(op: Operation): void {
    switch (op.kind) {
      case "gcode":
        out.push(...op.lines);
        return;
      case "probe":
        out.push(`G0 Z${fmt(job.clearanceZ)}`, `G0 X${fmt(op.at.x)} Y${fmt(op.at.y)}`);
        out.push("G38.2 Z-5 F60", `G10 L20 P1 Z${fmt(op.setZeroAt)}`, `G0 Z${fmt(job.safeZ)}`);
        return;
      case "autolevel":
        out.push(
          `G32 X${fmt(op.origin.x)} Y${fmt(op.origin.y)} A${fmt(op.width)} B${fmt(op.height)} I${op.nx} J${op.ny} H${fmt(job.safeZ)} F60`,
        );
        return;
      case "drill": {
        ensureTool(op.tool);
        const plunge = toolOf(op.tool)?.plungeMmMin ?? 100;
        for (const h of op.holes) {
          out.push(`G0 X${fmt(h.x)} Y${fmt(h.y)}`, `G0 Z${fmt(job.safeZ)}`);
          out.push(`G1 Z${fmt(op.depth)} F${fmt(plunge, 0)}`, `G0 Z${fmt(job.safeZ)}`);
        }
        return;
      }
      case "mill": {
        ensureTool(op.tool);
        const t = toolOf(op.tool);
        const feed = t?.feedMmMin ?? 300;
        const plunge = t?.plungeMmMin ?? 60;
        const step = op.stepDown ?? Math.abs(op.depth);
        const passes = Math.max(1, Math.ceil(Math.abs(op.depth) / step - 1e-9));
        for (const path of op.paths) {
          const first = path.points[0];
          if (!first) continue;
          out.push(`G0 Z${fmt(job.safeZ)}`, `G0 X${fmt(first.x)} Y${fmt(first.y)}`);
          for (let p = 1; p <= passes; p++) {
            const z = Math.max(op.depth, -step * p);
            out.push(`G1 Z${fmt(z)} F${fmt(plunge, 0)}`);
            const pts = path.closed ? [...path.points.slice(1), first] : path.points.slice(1);
            let firstFeed = true;
            for (const pt of pts) {
              out.push(`G1 X${fmt(pt.x)} Y${fmt(pt.y)}${firstFeed ? ` F${fmt(feed, 0)}` : ""}`);
              firstFeed = false;
            }
            if (!path.closed && p < passes) out.push(`G0 Z${fmt(job.safeZ)}`, `G0 X${fmt(first.x)} Y${fmt(first.y)}`);
          }
          out.push(`G0 Z${fmt(job.safeZ)}`);
        }
        return;
      }
    }
  }
}
