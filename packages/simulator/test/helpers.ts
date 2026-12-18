import { VirtualMachine } from "../src/machine";
import { getPreset } from "../src/presets";

export function machine(preset = "fabmill-v1", opts: { autoResume?: boolean } = { autoResume: true }) {
  return new VirtualMachine(getPreset(preset), opts);
}

/** Submit lines, run to idle, return per-line results. */
export function run(m: VirtualMachine, lines: string[]) {
  const results: Array<{ line: string; ok: boolean; code?: number }> = [];
  for (const l of lines) m.submit(l, (r) => results.push(r.ok ? { line: l, ok: true } : { line: l, ok: false, code: r.code }));
  m.runUntilIdle();
  return results;
}

export const failures = (rs: ReturnType<typeof run>) => rs.filter((r) => !r.ok);

/** Common preamble: home and put the work origin on the board top (approx). */
export const PREAMBLE = ["G21 G90 G94 G17", "$H", "G10 L2 P1 X80 Y60 Z-68.4", "G54"];
