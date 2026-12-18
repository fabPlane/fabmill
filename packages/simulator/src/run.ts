/**
 * Run a whole G-code program through the virtual machine on the accelerated clock (no protocol
 * in between) and collect the trace, summary and SVG. Used by `sim run` and the `pcb` command.
 */
import { VirtualMachine } from "./machine";
import { getPreset, type Preset } from "./presets";
import { buildSummary, type JobSummary } from "./summary";
import { renderTraceSvg, type SvgOptions } from "./svg";

export interface RunResult {
  machine: VirtualMachine;
  summary: JobSummary;
  svg: string;
  realMs: number;
}

export interface RunGcodeOptions {
  preset?: string | Preset;
  source?: string;
  svg?: SvgOptions;
  /** Hard cap on simulated time (default 24 h). */
  maxVirtualMs?: number;
}

export function runGcode(lines: string[], opts: RunGcodeOptions = {}): RunResult {
  const preset = typeof opts.preset === "object" ? opts.preset : getPreset(opts.preset ?? "fabmill-v1");
  const machine = new VirtualMachine(preset, { autoResume: true });
  const t0 = performance.now();
  for (const l of lines) machine.submit(l);
  machine.runUntilIdle(opts.maxVirtualMs);
  const realMs = performance.now() - t0;
  const summary = buildSummary(machine, {
    totalLines: lines.length,
    ...(opts.source ? { source: opts.source } : {}),
  });
  const svg = renderTraceSvg(machine.recorder, { summary, ...opts.svg });
  return { machine, summary, svg, realMs };
}

/** Split G-code text into lines (handles CRLF, keeps comments for tool headers). */
export function splitGcode(text: string): string[] {
  return text.split(/\r?\n/).filter((l) => l.trim().length > 0 && l.trim() !== "%");
}
