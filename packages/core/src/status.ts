/** Helpers for building MachineStatus objects from firmware status lines. */
import type { MachineState, MachineStatus, Vec3 } from "@fab-mill/protocol";

export function vec3(x = 0, y = 0, z = 0): Vec3 {
  return { x, y, z };
}

export function parseVec(text: string | undefined): Vec3 | undefined {
  if (!text) return undefined;
  const [x, y, z] = text.split(",").map(Number);
  if (x === undefined || y === undefined || z === undefined) return undefined;
  if (![x, y, z].every(Number.isFinite)) return undefined;
  return { x, y, z };
}

/** Map a Grbl/Smoothie/Carvera state word ("Idle", "Hold:0", "Alarm") to MachineState. */
export function mapStateWord(word: string): MachineState {
  const base = word.split(":")[0]!.toLowerCase();
  switch (base) {
    case "idle":
      return "idle";
    case "run":
      return "run";
    case "hold":
    case "pause":
      return "hold";
    case "jog":
      return "jog";
    case "home":
      return "home";
    case "alarm":
      return "alarm";
    case "door":
      return "door";
    case "check":
      return "check";
    case "sleep":
      return "sleep";
    case "tool":
      return "tool";
    default:
      return "unknown";
  }
}

export function emptyStatus(state: MachineState = "unknown"): MachineStatus {
  return { state, mpos: vec3(), wpos: vec3(), feed: 0, spindleRpm: 0 };
}
