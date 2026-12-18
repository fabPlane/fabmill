/**
 * Drill-only job from a single Excellon file (`fab-mill run <file.drl>`). Same program shape as
 * the PCB job minus isolation, autolevel and outline: home, probe the surface with the first drill,
 * then one tool block per drill size. Holes are translated so their lower-left bound is work (0,0)
 * unless an explicit source offset is given.
 */
import type { Job, Operation, Point2, Tool } from "@fab-mill/protocol";
import { planDrills } from "./drill-plan";
import { parseExcellon, type ExcellonFile } from "./excellon";
import {
  emitDrills,
  emitPreamble,
  emitProbe,
  emitToolBlockStart,
  vacuumOff,
  vacuumOn,
} from "./gcode-emit";
import { GcodeProgram } from "./gcode-program";
import { boundsOf } from "./geometry";
import { resolvePcbCamOptions, type PcbCamOptionsInput } from "./options";

export interface ExcellonJobOptions extends PcbCamOptionsInput {
  /** Subtracted from file coordinates. Default: the holes' lower-left bound. */
  sourceOffset?: Point2;
}

export interface ExcellonJobResult {
  job: Job;
  gcode: string[];
  drill: ExcellonFile;
  sourceOffset: Point2;
  warnings: string[];
}

export function excellonToJob(text: string, opts: ExcellonJobOptions = {}): ExcellonJobResult {
  const o = resolvePcbCamOptions({ name: "drill", ...opts });
  const drill = parseExcellon(text);
  const warnings = drill.warnings.map((w) => `drill: ${w}`);
  const b = boundsOf(drill.holes) ?? { minX: 0, minY: 0, maxX: 0, maxY: 0 };
  const off = opts.sourceOffset ?? { x: b.minX, y: b.minY };
  const groups = planDrills(drill, off.x, off.y);
  if (groups.length === 0) warnings.push("no holes in drill file");

  const tools: Tool[] = groups.map((g) => ({
    number: g.tool,
    kind: "drill",
    diameter: g.diameter,
    name: `drill ${Number(g.diameter.toFixed(4))}mm`,
    rpm: o.drill.rpm,
    plungeMmMin: o.drill.feed,
  }));
  const width = b.maxX - b.minX;
  const height = b.maxY - b.minY;
  const probeAt = { x: b.minX - off.x + width / 2, y: b.minY - off.y + height / 2 };
  const operations: Operation[] = [{ kind: "probe", at: probeAt, setZeroAt: 0 }];
  for (const g of groups)
    operations.push({ kind: "drill", tool: g.tool, depth: -o.drill.depth, holes: g.holes });
  const job: Job = {
    name: o.name,
    units: "mm",
    safeZ: o.safeZ,
    clearanceZ: o.clearanceZ,
    tools,
    material: { name: "FR4", thicknessMm: o.boardThickness, copperUm: 35 },
    operations,
  };

  const prog = new GcodeProgram();
  emitPreamble(prog, o, tools, { width, height });
  const vOn = vacuumOn(o);
  groups.forEach((g, i) => {
    if (i === 0) {
      emitProbe(prog, o, g.tool, probeAt, null);
      if (vOn) prog.raw(vOn);
      prog.spindleOn(o.drill.rpm);
    } else {
      emitToolBlockStart(prog, o, g.tool, o.drill.rpm);
    }
    emitDrills(prog, g.holes, o.drill.depth, o.drill.feed, o.safeZ);
    prog.spindleOff();
  });
  const vOff = vacuumOff(o);
  if (vOff && groups.length > 0) prog.raw(vOff);
  prog.rapid({ z: o.clearanceZ });
  prog.raw("M30");
  return { job, gcode: prog.toLines(), drill, sourceOffset: off, warnings };
}
