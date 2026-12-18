/**
 * Machine-level schemas: capabilities, identity, live status. Every driver reports the same
 * shape so the bridge and fabDesk UI never need vendor-specific code paths.
 */
import { z } from "zod/v4";

export const AxisSchema = z.enum(["x", "y", "z", "a"]);
export type Axis = z.infer<typeof AxisSchema>;

export const Vec3Schema = z.object({ x: z.number(), y: z.number(), z: z.number() });
export type Vec3 = z.infer<typeof Vec3Schema>;

export const RangeSchema = z.object({ min: z.number(), max: z.number() });
export type Range = z.infer<typeof RangeSchema>;

/** Travel envelope in machine coordinates (mm). */
export const TravelSchema = z.object({ x: RangeSchema, y: RangeSchema, z: RangeSchema });
export type Travel = z.infer<typeof TravelSchema>;

export const CapabilitiesSchema = z.object({
  axes: z.array(AxisSchema),
  travel: TravelSchema,
  stepsPerMm: z.object({ x: z.number(), y: z.number(), z: z.number() }).optional(),
  hasAtc: z.boolean(),
  toolSlots: z.number().int().nonnegative(),
  hasSurfaceProbe: z.boolean(),
  hasToolSetter: z.boolean(),
  hasAutolevel: z.boolean(),
  hasCamera: z.boolean(),
  hasVacuum: z.boolean(),
  hasAirBlast: z.boolean(),
  hasLight: z.boolean(),
  spindle: z.object({ minRpm: z.number(), maxRpm: z.number() }),
  maxFeedMmMin: z.number().positive(),
  /** Free-form flags ("binary-framing", "char-counting", "provisional-dialect", ...). */
  flags: z.array(z.string()).default([]),
});
export type Capabilities = z.infer<typeof CapabilitiesSchema>;

export const MachineInfoSchema = z.object({
  driver: z.string(),
  model: z.string(),
  firmware: z.string().optional(),
  protocol: z.string(),
  capabilities: CapabilitiesSchema,
});
export type MachineInfo = z.infer<typeof MachineInfoSchema>;

export const MachineStateSchema = z.enum([
  "disconnected",
  "idle",
  "run",
  "hold",
  "jog",
  "home",
  "alarm",
  "door",
  "check",
  "sleep",
  "tool",
  "unknown",
]);
export type MachineState = z.infer<typeof MachineStateSchema>;

export const MachineStatusSchema = z.object({
  state: MachineStateSchema,
  /** Raw firmware state string, e.g. "Hold:0". */
  rawState: z.string().optional(),
  mpos: Vec3Schema,
  wpos: Vec3Schema,
  feed: z.number().default(0),
  spindleRpm: z.number().default(0),
  tool: z.number().int().optional(),
  tlo: z.number().optional(),
  overrides: z
    .object({ feed: z.number(), rapid: z.number(), spindle: z.number() })
    .optional(),
  outputs: z
    .object({ vacuum: z.boolean(), air: z.boolean(), light: z.boolean() })
    .partial()
    .optional(),
  alarm: z.string().optional(),
  progress: z.number().min(0).max(1).optional(),
});
export type MachineStatus = z.infer<typeof MachineStatusSchema>;

export const OutputNameSchema = z.enum(["vacuum", "air", "light"]);
export type OutputName = z.infer<typeof OutputNameSchema>;
