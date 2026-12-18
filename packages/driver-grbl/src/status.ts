/**
 * Grbl 1.1 / grblHAL report parsing: "<State|MPos|WPos|WCO|FS|F|Ov|A|Bf|Pn|T>" status lines,
 * [PRB:...] probe results, and the numbered error/alarm tables (Grbl 1.1 documentation).
 */
import type { MachineStatus, Vec3 } from "@fab-mill/protocol";
import { mapStateWord, parseVec } from "@fab-mill/core";

export interface GrblStatus {
  state: string;
  mpos?: Vec3;
  wpos?: Vec3;
  wco?: Vec3;
  feed?: number;
  rpm?: number;
  overrides?: { feed: number; rapid: number; spindle: number };
  accessories?: string;
  buffer?: { blocks: number; bytes: number };
  pins?: string;
  tool?: number;
}

export function isStatusLine(line: string): boolean {
  return line.startsWith("<") && line.endsWith(">");
}

export function parseStatusLine(line: string): GrblStatus {
  const body = line.slice(1, -1);
  const [state, ...fields] = body.split("|");
  const s: GrblStatus = { state: state ?? "Unknown" };
  for (const f of fields) {
    const idx = f.indexOf(":");
    if (idx < 0) continue;
    const key = f.slice(0, idx);
    const val = f.slice(idx + 1);
    switch (key) {
      case "MPos": {
        const v = parseVec(val);
        if (v) s.mpos = v;
        break;
      }
      case "WPos": {
        const v = parseVec(val);
        if (v) s.wpos = v;
        break;
      }
      case "WCO": {
        const v = parseVec(val);
        if (v) s.wco = v;
        break;
      }
      case "FS": {
        const [fd, sp] = val.split(",").map(Number);
        if (fd !== undefined) s.feed = fd;
        if (sp !== undefined) s.rpm = sp;
        break;
      }
      case "F":
        s.feed = Number(val);
        break;
      case "Ov": {
        const [feed = 100, rapid = 100, spindle = 100] = val.split(",").map(Number);
        s.overrides = { feed, rapid, spindle };
        break;
      }
      case "A":
        s.accessories = val;
        break;
      case "Bf": {
        const [blocks = 0, bytes = 0] = val.split(",").map(Number);
        s.buffer = { blocks, bytes };
        break;
      }
      case "Pn":
        s.pins = val;
        break;
      case "T":
        s.tool = Number(val);
        break;
    }
  }
  return s;
}

/**
 * Merge a parsed report into a MachineStatus. Grbl sends WCO only every few reports, so the
 * caller passes the last known WCO.
 */
export function toMachineStatus(s: GrblStatus, lastWco: Vec3): MachineStatus {
  const wco = s.wco ?? lastWco;
  const mpos = s.mpos ?? (s.wpos ? add(s.wpos, wco) : { x: 0, y: 0, z: 0 });
  const wpos = s.wpos ?? sub(mpos, wco);
  const acc = s.accessories ?? "";
  return {
    state: mapStateWord(s.state),
    rawState: s.state,
    mpos,
    wpos,
    feed: s.feed ?? 0,
    spindleRpm: s.rpm ?? 0,
    ...(s.tool !== undefined ? { tool: s.tool } : {}),
    ...(s.overrides ? { overrides: s.overrides } : {}),
    outputs: { vacuum: acc.includes("F"), air: acc.includes("M") },
  };
}

const add = (a: Vec3, b: Vec3): Vec3 => ({ x: a.x + b.x, y: a.y + b.y, z: a.z + b.z });
const sub = (a: Vec3, b: Vec3): Vec3 => ({ x: a.x - b.x, y: a.y - b.y, z: a.z - b.z });

export function parseProbe(line: string): { pos: Vec3; hit: boolean } | null {
  const m = /^\[PRB:([-\d.]+),([-\d.]+),([-\d.]+)(?:,[-\d.]+)*:(\d)\]$/.exec(line);
  if (!m) return null;
  return { pos: { x: Number(m[1]), y: Number(m[2]), z: Number(m[3]) }, hit: m[4] === "1" };
}

export const GRBL_ERRORS: Record<number, string> = {
  1: "G-code words consist of a letter and a value. Letter was not found.",
  2: "Missing the expected G-code word value or numeric value format is not valid.",
  3: "Grbl '$' system command was not recognized or supported.",
  4: "Negative value received for an expected positive value.",
  5: "Homing cycle failure. Homing is not enabled via settings.",
  8: "Grbl '$' command cannot be used unless Grbl is IDLE.",
  9: "G-code commands are locked out during alarm or jog state.",
  10: "Soft limits cannot be enabled without homing also enabled.",
  11: "Max characters per line exceeded.",
  15: "Jog target exceeds machine travel.",
  16: "Jog command has no '=' or contains prohibited g-code.",
  20: "Unsupported or invalid g-code command found in block.",
  22: "Feed rate has not yet been set or is undefined.",
  24: "Two G-code commands that both require the use of the XYZ axis words were detected in the block.",
  26: "No axis words found in block for G-code command or current modal state which requires them.",
  33: "The motion command has an invalid target.",
  37: "Tool number not valid / no tool length available.",
};

export const GRBL_ALARMS: Record<number, string> = {
  1: "Hard limit triggered. Position likely lost; re-homing recommended.",
  2: "Soft limit: G-code motion target exceeds machine travel.",
  3: "Reset while in motion. Position likely lost; re-homing recommended.",
  4: "Probe fail. Probe is not in the expected initial state.",
  5: "Probe fail. Probe did not contact the workpiece.",
  6: "Homing fail. The active homing cycle was reset.",
  7: "Homing fail. Safety door was opened during homing.",
  8: "Homing fail. Pull off travel failed to clear limit switch.",
  9: "Homing fail. Could not find limit switch.",
  10: "Emergency stop.",
  70: "ATC: tool not in rack (simulator extension).",
  71: "ATC: tool setter did not trigger (simulator extension).",
};
