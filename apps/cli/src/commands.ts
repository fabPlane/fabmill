/** Machine commands: connect, status, home, jog, run (G-code or Excellon). */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { excellonToJob } from "@fab-mill/cam";
import { buildSummary, formatSummary, getPreset, renderTraceSvg, splitGcode } from "@fab-mill/simulator";
import type { MachineStatus } from "@fab-mill/protocol";
import { openConnection, simPresetFor, type ConnectFlags } from "./connect";

const fmtStatus = (s: MachineStatus) =>
  `${s.state.toUpperCase()}${s.rawState ? ` (${s.rawState})` : ""}  MPos ${s.mpos.x.toFixed(3)}, ${s.mpos.y.toFixed(3)}, ${s.mpos.z.toFixed(3)}  WPos ${s.wpos.x.toFixed(3)}, ${s.wpos.y.toFixed(3)}, ${s.wpos.z.toFixed(3)}  F ${s.feed} S ${s.spindleRpm}${s.tool !== undefined ? `  T${s.tool}` : ""}`;

export async function connectCommand(flags: ConnectFlags): Promise<number> {
  const c = await openConnection(flags);
  try {
    const info = c.driver.info!;
    console.log(`connected: ${c.describe} via driver "${info.driver}" (${info.protocol})`);
    console.log(`  model     ${info.model}`);
    console.log(`  firmware  ${info.firmware ?? "?"}`);
    const t = info.capabilities.travel;
    console.log(`  travel    X ${t.x.min}…${t.x.max}  Y ${t.y.min}…${t.y.max}  Z ${t.z.min}…${t.z.max} mm`);
    console.log(`  features  ATC ${info.capabilities.hasAtc ? `yes (${info.capabilities.toolSlots})` : "no"}, probe ${info.capabilities.hasSurfaceProbe}, spindle ≤${info.capabilities.spindle.maxRpm} rpm`);
    console.log(`  status    ${fmtStatus(await c.driver.status())}`);
  } finally {
    await c.close();
  }
  return 0;
}

export async function statusCommand(flags: ConnectFlags): Promise<number> {
  const c = await openConnection(flags);
  try {
    console.log(fmtStatus(await c.driver.status()));
  } finally {
    await c.close();
  }
  return 0;
}

export async function homeCommand(flags: ConnectFlags): Promise<number> {
  const c = await openConnection(flags);
  try {
    await c.driver.home();
    console.log(`homed. ${fmtStatus(await c.driver.status())}`);
  } finally {
    await c.close();
  }
  return 0;
}

export async function jogCommand(flags: ConnectFlags & { x?: string; y?: string; z?: string; feed?: string; home?: boolean }): Promise<number> {
  const c = await openConnection(flags);
  try {
    if (flags.home) await c.driver.home();
    await c.driver.jog({
      ...(flags.x ? { x: Number(flags.x) } : {}),
      ...(flags.y ? { y: Number(flags.y) } : {}),
      ...(flags.z ? { z: Number(flags.z) } : {}),
      feed: Number(flags.feed ?? 1000),
    });
    console.log(`jogged. ${fmtStatus(await c.driver.status())}`);
  } finally {
    await c.close();
  }
  return 0;
}

export async function runCommand(
  file: string,
  flags: ConnectFlags & { out?: string; "no-home"?: boolean; depth?: string },
): Promise<number> {
  const text = await Bun.file(file).text();
  let lines: string[];
  const isDrill = /\.(drl|xln|txt|exc)$/i.test(file) || /^M48/m.test(text);
  if (isDrill) {
    const preset = getPreset(simPresetFor(flags));
    const r = excellonToJob(text, {
      name: file,
      workOrigin: { x: preset.workOrigin.x, y: preset.workOrigin.y, z: preset.bedZ + preset.stock.thickness },
      ...(flags.depth ? { drill: { depth: Number(flags.depth) } } : {}),
    });
    lines = r.gcode;
    console.log(`Excellon ${file}: ${r.drill.holes.length} holes, ${r.drill.tools.length} tool(s) → ${lines.length} G-code lines`);
  } else lines = splitGcode(text);
  const c = await openConnection(flags);
  try {
    if (!flags["no-home"] && !lines.some((l) => /^\s*\$H/i.test(l))) await c.driver.home();
    let last = -1;
    const res = await c.driver.runProgram(lines, {
      onProgress: (p) => {
        const pct = Math.floor(p.fraction * 20);
        if (pct !== last) {
          last = pct;
          process.stderr.write(`\r  progress ${(p.fraction * 100).toFixed(0).padStart(3)}% (${p.linesSent}/${p.linesTotal} lines)`);
        }
      },
    });
    process.stderr.write("\n");
    console.log(`job ${res.ok ? "completed" : res.cancelled ? "cancelled" : "FAILED"}: ${res.linesSent}/${res.linesTotal} lines in ${res.durationMs} ms${res.errors.length ? " — " + res.errors.join("; ") : ""}`);
    console.log(fmtStatus(await c.driver.status()));
    if (c.sim) {
      const summary = buildSummary(c.sim.machine, { totalLines: lines.length, source: file });
      console.log(formatSummary(summary));
      if (flags.out) {
        mkdirSync(flags.out, { recursive: true });
        await Bun.write(join(flags.out, "trace.svg"), renderTraceSvg(c.sim.machine.recorder, { summary, title: `Job: ${file}`, subtitle: c.describe }));
        await Bun.write(join(flags.out, "summary.json"), JSON.stringify(summary, null, 2));
        console.log(`wrote ${join(flags.out, "trace.svg")}, ${join(flags.out, "summary.json")}`);
      }
    }
    return res.ok ? 0 : 2;
  } finally {
    await c.close();
  }
}
