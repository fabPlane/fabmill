/**
 * Motion blocks and the look-ahead planner. Execution integrates velocity on a fixed tick
 * (trapezoidal profile: accelerate at `accel`, cruise, and brake so that the block's planned exit
 * speed is met). Exit speeds come from Grbl-style junction deviation, recomputed whenever a block
 * is queued, so short segment chains run smoothly instead of stopping at every vertex.
 */
import type { Vec3 } from "@fab-mill/protocol";

export type TimeCategory =
  | "rapid"
  | "cut"
  | "plunge"
  | "probe"
  | "autolevel"
  | "toolchange"
  | "spindle"
  | "dwell"
  | "homing"
  | "jog"
  | "hold";

export interface ProbeSpec {
  /** toward: stop on contact; away: stop on loss of contact. */
  mode: "toward" | "away";
  /** Alarm if the move completes without a trigger. */
  failAlarm: boolean;
  /** Which input: copper surface probe or the tool setter. */
  input: "surface" | "setter";
  onResult: (hit: boolean, at: Vec3) => void;
}

export interface MoveBlock {
  kind: "move";
  start: Vec3;
  end: Vec3;
  length: number;
  dir: Vec3;
  /** Nominal speed, mm/s (feed or rapid). */
  vNominal: number;
  rapid: boolean;
  accel: number;
  vExit: number;
  category: TimeCategory;
  probe?: ProbeSpec;
  /** Distance already travelled, mm. */
  done: number;
  /** Feed in mm/min as commanded (for status / trace). */
  feedMmMin: number;
  /** 1-based index of the program line that queued this move (trace / timeline). */
  line?: number;
}

export interface DwellBlock {
  kind: "dwell";
  ms: number;
  elapsed: number;
  category: TimeCategory;
}

export interface ActionBlock {
  kind: "action";
  run: () => void;
}

export type Block = MoveBlock | DwellBlock | ActionBlock;

export interface AxisLimits {
  maxRate: Vec3; // mm/min
  accel: Vec3; // mm/s²
  junctionDeviation: number;
}

export function sub(a: Vec3, b: Vec3): Vec3 {
  return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z };
}

export function len(v: Vec3): number {
  return Math.hypot(v.x, v.y, v.z);
}

export function lerp(a: Vec3, b: Vec3, t: number): Vec3 {
  return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, z: a.z + (b.z - a.z) * t };
}

/** Build a move block, limiting speed/accel by the per-axis limits along its direction. */
export function makeMove(
  start: Vec3,
  end: Vec3,
  opts: { feedMmMin: number; rapid: boolean; category: TimeCategory; probe?: ProbeSpec },
  limits: AxisLimits,
): MoveBlock | null {
  const d = sub(end, start);
  const length = len(d);
  if (length < 1e-9) return null;
  const dir = { x: d.x / length, y: d.y / length, z: d.z / length };
  let vMax = Infinity;
  let aMax = Infinity;
  for (const ax of ["x", "y", "z"] as const) {
    const c = Math.abs(dir[ax]);
    if (c < 1e-12) continue;
    vMax = Math.min(vMax, limits.maxRate[ax] / 60 / c);
    aMax = Math.min(aMax, limits.accel[ax] / c);
  }
  const requested = opts.rapid ? Infinity : opts.feedMmMin / 60;
  return {
    kind: "move",
    start,
    end,
    length,
    dir,
    vNominal: Math.min(vMax, requested),
    rapid: opts.rapid,
    accel: aMax,
    vExit: 0,
    category: opts.category,
    ...(opts.probe ? { probe: opts.probe } : {}),
    done: 0,
    feedMmMin: opts.rapid ? limits.maxRate.x : opts.feedMmMin,
  };
}

/** Max junction speed between two consecutive moves (Grbl junction deviation). */
export function junctionSpeed(a: MoveBlock, b: MoveBlock, deviation: number): number {
  const cos = -(a.dir.x * b.dir.x + a.dir.y * b.dir.y + a.dir.z * b.dir.z);
  if (cos > 0.999999) return 0; // full reversal
  if (cos < -0.999999) return Math.min(a.vNominal, b.vNominal); // straight
  const sinHalf = Math.sqrt((1 - cos) / 2);
  const accel = Math.min(a.accel, b.accel);
  return Math.sqrt((accel * deviation * sinHalf) / (1 - sinHalf));
}

/**
 * Backward pass over [current, ...queue]: set each move's exit speed so that every later block
 * can still brake in time. Probe moves and non-move blocks force a stop.
 */
export function replan(blocks: Block[], deviation: number, speedScale: (b: MoveBlock) => number): void {
  let nextEntryMax = 0;
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i]!;
    if (b.kind !== "move") {
      nextEntryMax = 0;
      continue;
    }
    const next = blocks[i + 1];
    let exit = 0;
    if (next && next.kind === "move" && !b.probe && !next.probe && b.rapid === next.rapid) {
      exit = Math.min(
        junctionSpeed(b, next, deviation),
        b.vNominal * speedScale(b),
        next.vNominal * speedScale(next),
        nextEntryMax,
      );
    }
    b.vExit = exit;
    const remaining = b.length - b.done;
    nextEntryMax = Math.sqrt(exit * exit + 2 * b.accel * remaining);
  }
}

/**
 * Advance a move by up to dt seconds from speed v. Returns the new speed, distance travelled and
 * time actually used (less than dt when the block finishes inside this step).
 */
export function stepMove(
  b: MoveBlock,
  v: number,
  dt: number,
  vTarget: number,
): { v: number; ds: number; used: number; finished: boolean } {
  const remaining = b.length - b.done;
  // Highest end-of-step speed v2 that still lets us brake to vExit over what remains AFTER this
  // step: v2² = vExit² + 2a(remaining − (v + v2)·dt/2), solved for v2.
  const a = b.accel;
  const c = b.vExit * b.vExit + 2 * a * remaining - a * dt * v;
  const vBrake = c > 0 ? (-a * dt + Math.sqrt(a * a * dt * dt + 4 * c)) / 2 : 0;
  const target = Math.min(vTarget, vBrake);
  let v2: number;
  if (v < target) v2 = Math.min(target, v + b.accel * dt);
  else v2 = Math.max(target, v - b.accel * dt);
  let ds = ((v + v2) / 2) * dt;
  // Ensure progress at the very end of a block (zero exit speed) so it always finishes.
  if (ds <= 1e-12 && vTarget > 0) {
    v2 = Math.min(vTarget, Math.max(v2, b.accel * dt));
    ds = ((v + v2) / 2) * dt;
  }
  if (ds >= remaining - 1e-9) {
    const avg = Math.max((v + v2) / 2, 1e-9);
    const used = Math.min(dt, remaining / avg);
    return { v: b.vExit > 0 ? Math.min(v2, b.vExit) : 0, ds: remaining, used, finished: true };
  }
  return { v: v2, ds, used: dt, finished: false };
}
