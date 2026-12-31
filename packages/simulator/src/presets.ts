/**
 * Machine presets for the simulator, zod-validated. Travel sizes come from the specs in this repo;
 * feed rates, accelerations, spindle ramps and rack geometry are ESTIMATES (marked `estimated`)
 * chosen to be plausible for each class of machine, not vendor data.
 *
 * Simulator frame (all presets): X and Y run from 0 to +travel, Z from -travel (down) to 0 (top);
 * homing goes to `home`. Real Carvera machines use a negative frame; the driver/host hides that.
 */
import { z } from "zod/v4";
import { LPKF_MODELS, type Capabilities } from "@fab-mill/protocol";

const V3 = z.object({ x: z.number(), y: z.number(), z: z.number() });
const V2 = z.object({ x: z.number(), y: z.number() });

export const SimToolSchema = z.object({
  number: z.number().int(),
  /** True length beyond the reference gauge length, mm (what the tool setter measures). */
  lengthOffset: z.number(),
  diameter: z.number().positive(),
  kind: z.enum(["vbit", "endmill", "drill", "probe"]),
  name: z.string(),
  /** Not in the ATC rack: changed by the operator (CAM header `(TOOL Tn D.. KIND MANUAL ...)`). */
  manual: z.boolean().optional(),
});
export type SimTool = z.infer<typeof SimToolSchema>;

export const PresetSchema = z.object({
  id: z.string(),
  lpkfModel: z.enum(["S62", "S63", "S64", "S103", "S104"]).optional(),
  name: z.string(),
  vendor: z.string(),
  travel: z.object({ x: z.number().positive(), y: z.number().positive(), z: z.number().positive() }),
  home: V3,
  /** Max rate per axis (mm/min) and acceleration (mm/s²). */
  maxRate: V3,
  accel: V3,
  homingRate: z.number().positive(),
  /** Grbl junction deviation (mm). */
  junctionDeviation: z.number().positive(),
  estimated: z.array(z.string()),
  spindle: z.object({
    minRpm: z.number(),
    maxRpm: z.number().positive(),
    /** Spin-up/down ramp in rpm per second. */
    rampRpmPerS: z.number().positive(),
  }),
  atc: z.object({
    enabled: z.boolean(),
    slots: z.array(V2),
    slotZ: z.number(),
    clearanceZ: z.number(),
    colletMs: z.number().nonnegative(),
  }),
  toolSetter: z.object({ x: z.number(), y: z.number(), topZ: z.number(), radius: z.number() }),
  /** Machine Z of the bed / spoilboard top. */
  bedZ: z.number(),
  /** Copper-clad stock fixed on the bed (machine coords of its lower-left corner). */
  stock: z.object({
    origin: V2,
    width: z.number().positive(),
    height: z.number().positive(),
    thickness: z.number().positive(),
    copperUm: z.number().positive(),
    /** Peak-to-peak warp of the board surface across the stock, mm. */
    warp: z.number().nonnegative(),
  }),
  /** Suggested work origin for jobs (board lower-left, machine coords). */
  workOrigin: V2,
  tools: z.array(SimToolSchema),
  hasVacuum: z.boolean(),
  hasAirBlast: z.boolean(),
  hasLight: z.boolean(),
  softLimits: z.boolean(),
  hardLimits: z.boolean(),
  /** Planner buffer (blocks) and serial RX buffer (bytes, for char-counting streaming). */
  plannerBlocks: z.number().int().positive(),
  rxBufferBytes: z.number().int().positive(),
  stepsPerMm: V3,
});
export type Preset = z.infer<typeof PresetSchema>;

function rack(n: number, x0: number, dx: number, y: number) {
  return Array.from({ length: n }, (_, i) => ({ x: x0 + i * dx, y }));
}

/** Default rack contents for PCB work. Lengths differ so TLO measurement matters. */
const PCB_TOOLS: SimTool[] = [
  { number: 1, lengthOffset: 1.234, diameter: 0.2, kind: "vbit", name: "V-bit 30° 0.2 mm" },
  { number: 2, lengthOffset: 2.871, diameter: 0.3, kind: "drill", name: "Drill 0.3 mm" },
  { number: 3, lengthOffset: 0.652, diameter: 1.0, kind: "endmill", name: "End mill 1.0 mm" },
  { number: 4, lengthOffset: 3.105, diameter: 0.8, kind: "drill", name: "Drill 0.8 mm" },
  { number: 5, lengthOffset: 2.44, diameter: 1.0, kind: "drill", name: "Drill 1.0 mm" },
  { number: 6, lengthOffset: 1.9, diameter: 2.0, kind: "endmill", name: "End mill 2.0 mm" },
];

const ESTIMATED = ["maxRate", "accel", "homingRate", "spindle.rampRpmPerS", "atc.slots", "toolSetter", "bedZ"];

export const PRESETS: Record<string, Preset> = {
  "fabmill-v1": PresetSchema.parse({
    id: "fabmill-v1",
    name: "fabPlane mill v1 (Teensy 4.1 + grblHAL, closed-loop, NR50 ATC)",
    vendor: "fabPlane",
    travel: { x: 300, y: 200, z: 80 },
    home: { x: 0, y: 0, z: 0 },
    maxRate: { x: 3000, y: 3000, z: 1500 },
    accel: { x: 800, y: 800, z: 400 },
    homingRate: 1500,
    junctionDeviation: 0.01,
    estimated: ESTIMATED,
    spindle: { minRpm: 5000, maxRpm: 60000, rampRpmPerS: 30000 },
    atc: { enabled: true, slots: rack(10, 30, 20, 190), slotZ: -40, clearanceZ: -2, colletMs: 400 },
    toolSetter: { x: 285, y: 185, topZ: -50, radius: 4 },
    bedZ: -70,
    stock: { origin: { x: 60, y: 40 }, width: 160, height: 110, thickness: 1.6, copperUm: 35, warp: 0.08 },
    workOrigin: { x: 80, y: 60 },
    tools: PCB_TOOLS,
    hasVacuum: true,
    hasAirBlast: true,
    hasLight: true,
    softLimits: true,
    hardLimits: true,
    plannerBlocks: 32,
    rxBufferBytes: 1024,
    stepsPerMm: { x: 2000, y: 2000, z: 2000 },
  }),
  "carvera-c1": PresetSchema.parse({
    id: "carvera-c1",
    name: "Makera Carvera C1 (ATC)",
    vendor: "Makera",
    travel: { x: 340, y: 240, z: 130 },
    home: { x: 340, y: 240, z: 0 },
    maxRate: { x: 3000, y: 3000, z: 1500 },
    accel: { x: 500, y: 500, z: 300 },
    homingRate: 1200,
    junctionDeviation: 0.02,
    estimated: ESTIMATED,
    spindle: { minRpm: 0, maxRpm: 15000, rampRpmPerS: 5000 },
    atc: { enabled: true, slots: rack(6, 20, 20, 230), slotZ: -90, clearanceZ: -2, colletMs: 600 },
    toolSetter: { x: 10, y: 230, topZ: -100, radius: 4 },
    bedZ: -120,
    stock: { origin: { x: 80, y: 60 }, width: 160, height: 110, thickness: 1.6, copperUm: 35, warp: 0.08 },
    workOrigin: { x: 100, y: 80 },
    tools: PCB_TOOLS,
    hasVacuum: true,
    hasAirBlast: true,
    hasLight: true,
    softLimits: true,
    hardLimits: true,
    plannerBlocks: 32,
    rxBufferBytes: 128,
    stepsPerMm: { x: 200, y: 200, z: 200 },
  }),
  ...Object.fromEntries((["S62", "S63", "S64", "S103", "S104"] as const).map(model => {
    const preset = lpkfPreset(model);
    return [preset.id, preset];
  })),
};

function lpkfPreset(model: NonNullable<Preset["lpkfModel"]>): Preset {
  const m = LPKF_MODELS[model];
  return PresetSchema.parse({
    lpkfModel: model,
    id: `lpkf-${model.toLowerCase()}`,
    name: `LPKF ProtoMat ${model} (${m.controller}) — provisional`,
    vendor: "LPKF",
    travel: m.travel,
    home: { x: 0, y: 0, z: 0 },
    maxRate: { x: 9000, y: 9000, z: 1200 },
    accel: { x: 1000, y: 1000, z: 500 },
    homingRate: 2000,
    junctionDeviation: 0.01,
    estimated: ESTIMATED,
    spindle: { minRpm: 10000, maxRpm: m.maxRpm, rampRpmPerS: 20000 },
    atc: { enabled: true, slots: rack(m.toolSlots, 10, 10, 295), slotZ: -15, clearanceZ: -1, colletMs: 300 },
    toolSetter: { x: 220, y: 295, topZ: -20, radius: 3 },
    bedZ: 5 - m.travel.z,
    stock: { origin: { x: 30, y: 60 }, width: 160, height: 110, thickness: 1.6, copperUm: 35, warp: 0.08 },
    workOrigin: { x: 50, y: 80 },
    tools: Array.from({ length: m.toolSlots }, (_, i) => ({
      ...PCB_TOOLS[i % PCB_TOOLS.length]!, number: i + 1,
    })),
    hasVacuum: true,
    hasAirBlast: false,
    hasLight: false,
    softLimits: true,
    hardLimits: true,
    plannerBlocks: 32,
    rxBufferBytes: 256,
    stepsPerMm: { x: 1000, y: 1000, z: 1000 },
  });
}

export function getPreset(id: string): Preset {
  const p = PRESETS[id];
  if (!p) throw new Error(`unknown preset "${id}" (have: ${Object.keys(PRESETS).join(", ")})`);
  return structuredClone(p);
}

export function listPresets(): Preset[] {
  return Object.values(PRESETS);
}

/** Capabilities as a driver would report them for this preset. */
export function presetCapabilities(p: Preset): Capabilities {
  return {
    axes: ["x", "y", "z"],
    travel: {
      x: { min: 0, max: p.travel.x },
      y: { min: 0, max: p.travel.y },
      z: { min: -p.travel.z, max: 0 },
    },
    stepsPerMm: p.stepsPerMm,
    hasAtc: p.atc.enabled,
    toolSlots: p.atc.slots.length,
    hasSurfaceProbe: true,
    hasToolSetter: true,
    hasAutolevel: true,
    hasCamera: p.lpkfModel ? LPKF_MODELS[p.lpkfModel].camera === true : false,
    hasVacuum: p.hasVacuum,
    hasAirBlast: p.hasAirBlast,
    hasLight: p.hasLight,
    spindle: { minRpm: p.spindle.minRpm, maxRpm: p.spindle.maxRpm },
    maxFeedMmMin: Math.max(p.maxRate.x, p.maxRate.y),
    flags: [],
  };
}
