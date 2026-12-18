/**
 * HPGL-style SMCU4 command encoder. Syntax is [C]; semantics
 * [I] unless noted. Every function returns one command WITHOUT the trailing ";" — use
 * joinPayload / packCommands from ./telegram to build payloads.
 * Units: integer motor steps (default 1000 steps/mm = 1 µm/step) [I]; speeds in µm/s [I].
 * Axis numbers follow !ON: 1 = X, 2 = Y, 3 = Z [I].
 * TODO(hardware-capture): whether a space separates "!XX" from its arguments is unverified; the
 * simulator accepts both.
 */

export const Axis = { X: 1, Y: 2, Z: 3 } as const;
export type AxisNumber = (typeof Axis)[keyof typeof Axis];

/** Logical I/O ports [C]. */
export const LpkfPorts = {
  OUT_BASE: 400, // OUT_0..OUT_7 = 400..407
  IN_BASE: 410, // IN_0..IN_7 = 410..417
  EXT_OUT_BASE: 430, // extension OUT 430..437
  EXT_IN_BASE: 440, // extension IN 440..447
  /** Vacuum table / extraction = OUT_3 [C]. */
  VACUUM: 403,
} as const;

export function isValidPort(port: number): boolean {
  return [400, 410, 430, 440].some((b) => Number.isInteger(port) && port >= b && port <= b + 7);
}

const int = (n: number): string => {
  if (!Number.isFinite(n)) throw new RangeError(`not a finite number: ${n}`);
  return String(Math.round(n));
};
const cmd = (op: string, ...args: Array<number | string>): string =>
  args.length ? `${op} ${args.map((a) => (typeof a === "number" ? int(a) : a)).join(",")}` : op;

/** Unit conversion between millimetres and integer motor steps. */
export interface StepScale {
  stepsPerMm: number;
}
export const mmToSteps = (mm: number, s: StepScale): number => Math.round(mm * s.stepsPerMm);
export const stepsToMm = (steps: number, s: StepScale): number => steps / s.stepsPerMm;
/** mm/min → µm/s (VS / !VZ units [I]). */
export const feedToUmPerS = (mmPerMin: number): number => Math.max(1, Math.round((mmPerMin * 1000) / 60));

// ---- init / status ----
export const IN = () => "IN";
export const OS = () => "OS";
export const readPosition = (axis: AxisNumber) => cmd("!ON", axis);
/** Keep-alive; the literal `!KA30000` is [C] (30 s timeout [I]). */
export const keepAlive = (ms = 30000) => `!KA${int(ms)}`;

// ---- XY motion (steps) ----
export const PA = (x: number, y: number) => cmd("PA", x, y);
export const PR = (dx: number, dy: number) => cmd("PR", dx, dy);
export const PU = () => "PU";
export const PD = () => "PD";
/** Arc about absolute centre (cx, cy), sweep in degrees (positive = counter-clockwise) [I]. */
export const AA = (cx: number, cy: number, angleDeg: number) =>
  `AA ${int(cx)},${int(cy)},${Number(angleDeg.toFixed(3))}`;
/** XY velocity in µm/s [I]. */
export const VS = (umPerS: number) => cmd("VS", umPerS);

// ---- Z ----
export const VZ = (umPerS: number, axis: AxisNumber = Axis.Z) => cmd("!VZ", umPerS, axis);
export const ZA = (z: number, axis: AxisNumber = Axis.Z) => cmd("!ZA", z, axis);
export const ZR = (dz: number, axis: AxisNumber = Axis.Z) => cmd("!ZR", dz, axis);
/** Free-drive (head-up) height [I]. */
export const ZP = (z: number, axis: AxisNumber = Axis.Z) => cmd("!ZP", z, axis);
/** Reference (home) an axis; 0 = all [I]. */
export const IS = (axis: number) => cmd("!IS", axis);
/** Soft range [I]. */
export const SR = (min: number, max: number, axis: AxisNumber) => cmd("!SR", min, max, axis);
/** Resolution (nm/step per the emulator) [I]. */
export const RS = (r: number, axis: AxisNumber) => cmd("!RS", r, axis);

// ---- I/O ----
export const WR = (port: number, value: number) => cmd("!WR", port, value);
export const RD = (port: number) => cmd("!RD", port);

// ---- direct control [I] ----
/** Move to the tool-change position [I]. */
export const TC = () => "!TC";
export const GO = () => "!GO";
export const ST = () => "!ST";
export const CB = () => "!CB";
export const RP = () => "!RP";
