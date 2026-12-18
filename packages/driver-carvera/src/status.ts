/**
 * Carvera status line parser:
 *   <State|MPos:x,y,z,a,b|WPos:...|F:cur,target,ovr|S:rpm,target,ovr,vac,...|T:tool,tlo[,target]|
 *    W:..|L:..|P:lines,percent,secs|A:atc|O:..|H:halt|C:model,func,inch,abs>
 * Every group except the state word is optional; unknown groups are ignored.
 */
import { mapStateWord, parseVec } from "@fab-mill/core";
import type { MachineStatus } from "@fab-mill/protocol";

/** Halt reasons (H:). */
export const HALT_REASONS: Record<number, string> = {
  1: "manual halt",
  2: "homing failed",
  3: "probe failed",
  4: "tool calibration failed",
  5: "ATC homing failed",
  6: "ATC: invalid tool",
  7: "ATC: no tool in spindle",
  8: "ATC: spindle already has a tool",
  9: "spindle overheated",
  10: "soft limit",
  11: "cover open",
  12: "probe invalid",
  13: "emergency stop",
  14: "power supply overheated",
  15: "machine not homed",
  21: "hard limit (reset required)",
  22: "X motor alarm (reset required)",
  23: "Y motor alarm (reset required)",
  24: "Z motor alarm (reset required)",
  25: "spindle stall (reset required)",
  26: "SD card error (reset required)",
  41: "spindle alarm (power cycle required)",
};

export function haltText(code: number): string {
  return HALT_REASONS[code] ?? `halt reason ${code}`;
}

/** How a halt is cleared: 1–15 clear with $X/M999, 21–26 need a reset, 41 a power cycle. */
export function haltSeverity(code: number): "clear" | "reset" | "power-cycle" {
  if (code >= 41) return "power-cycle";
  if (code >= 21) return "reset";
  return "clear";
}

export const ATC_STATES: Record<number, string> = {
  0: "none",
  1: "drop",
  2: "pick",
  3: "calibrate",
  4: "margin",
  5: "z-probe",
  6: "autolevel",
  9: "done",
};

export interface CarveraStatusExtras {
  /** H: halt reason, if present. */
  halt?: number;
  /** A: ATC state, if present. */
  atcState?: number;
  /** C: model id and function bitfield (bit 2 = ATC). */
  model?: number;
  funcSetting?: number;
  /** P: playback progress (only while a stored file plays). */
  playback?: { lines: number; percent: number; seconds: number };
  /** Target tool (third T: value, manual-tool-change machines only). */
  targetTool?: number;
}

const nums = (s: string | undefined): number[] => (s ? s.split(",").map(Number) : []);

/** Parse one status line. Returns null if it is not a `<...>` status line. */
export function parseCarveraStatus(line: string): (MachineStatus & { extras: CarveraStatusExtras }) | null {
  const m = /<([^>]*)>/.exec(line);
  if (!m) return null;
  const groups = m[1]!.split("|");
  const rawState = groups[0] ?? "";
  if (!rawState) return null;
  const fields = new Map<string, string>();
  for (const g of groups.slice(1)) {
    const i = g.indexOf(":");
    if (i > 0) fields.set(g.slice(0, i), g.slice(i + 1));
  }
  const firstThree = (v: string | undefined) => (v ? v.split(",").slice(0, 3).join(",") : undefined);
  const mpos = parseVec(firstThree(fields.get("MPos"))) ?? { x: 0, y: 0, z: 0 };
  const wpos = parseVec(firstThree(fields.get("WPos"))) ?? { ...mpos };
  const f = nums(fields.get("F"));
  const s = nums(fields.get("S"));
  const t = nums(fields.get("T"));
  const extras: CarveraStatusExtras = {};
  const status: MachineStatus & { extras: CarveraStatusExtras } = {
    state: mapStateWord(rawState),
    rawState,
    mpos,
    wpos,
    feed: f[0] ?? 0,
    spindleRpm: s[0] ?? 0,
    extras,
  };
  if (f.length >= 3 || s.length >= 3) {
    status.overrides = { feed: f[2] ?? 100, rapid: 100, spindle: s[2] ?? 100 };
  }
  if (s.length >= 4) {
    status.outputs = { vacuum: s[3] === 1 };
    if (s.length >= 7) status.outputs.air = s[6] === 1;
  }
  if (t.length >= 1 && Number.isFinite(t[0])) status.tool = Math.trunc(t[0]!);
  if (t.length >= 2 && Number.isFinite(t[1])) status.tlo = t[1]!;
  if (t.length >= 3 && Number.isFinite(t[2])) extras.targetTool = t[2]!;
  const h = fields.get("H");
  if (h !== undefined && Number.isFinite(Number(h))) {
    extras.halt = Number(h);
    status.alarm = haltText(extras.halt);
  }
  const a = fields.get("A");
  if (a !== undefined) extras.atcState = Number(a);
  const c = nums(fields.get("C"));
  if (c.length >= 2) {
    extras.model = c[0]!;
    extras.funcSetting = c[1]!;
  }
  const p = nums(fields.get("P"));
  if (p.length >= 3) {
    extras.playback = { lines: p[0]!, percent: p[1]!, seconds: p[2]! };
    status.progress = Math.min(1, Math.max(0, p[1]! / 100));
  }
  return status;
}

/** Parse `model = C1, <MachineModel>, <FuncSetting>, <probeAddr>[, ...]`. */
export function parseModelReply(line: string): { model: string; machineModel: number; funcSetting: number; hasAtc: boolean } | null {
  const m = /^model\s*=\s*(.*)$/i.exec(line.trim());
  if (!m) return null;
  const parts = m[1]!.split(",").map((p) => p.trim());
  const model = parts[0] ?? "unknown";
  const machineModel = Number(parts[1] ?? 0) || 0;
  const funcSetting = Number(parts[2] ?? 0) || 0;
  return { model, machineModel, funcSetting, hasAtc: (funcSetting & 4) !== 0 };
}

/** Parse `version = x.y.z`. */
export function parseVersionReply(line: string): string | null {
  const m = /^version\s*=\s*(.+)$/i.exec(line.trim());
  return m ? m[1]!.trim() : null;
}

/** Parse "ALARM:<halt> <text>" (also tolerates "ALARM: text"). */
export function parseAlarmLine(line: string): { code: string; message: string } | null {
  const m = /^ALARM:\s*(\d+)?\s*(.*)$/i.exec(line.trim());
  if (!m) return null;
  const code = m[1] ?? "0";
  const text = m[2]?.trim() || haltText(Number(code));
  return { code, message: text };
}
