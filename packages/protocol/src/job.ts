/**
 * Neutral job model. CAM produces it, drivers consume it. A job is a list of operations; a G-code
 * machine renders it with core's jobToGcode, the LPKF driver renders its own telegrams.
 */
import { z } from "zod/v4";

export const Point2Schema = z.object({ x: z.number(), y: z.number() });
export type Point2 = z.infer<typeof Point2Schema>;

export const ToolKindSchema = z.enum(["vbit", "endmill", "drill", "probe"]);
export type ToolKind = z.infer<typeof ToolKindSchema>;

export const ToolSchema = z.object({
  number: z.number().int(),
  kind: ToolKindSchema,
  /** Effective cutting diameter in mm (for a V-bit: width at the cut depth). */
  diameter: z.number().positive(),
  name: z.string().optional(),
  angleDeg: z.number().optional(),
  rpm: z.number().positive().optional(),
  feedMmMin: z.number().positive().optional(),
  plungeMmMin: z.number().positive().optional(),
  /** "manual": not in the ATC rack, the operator changes it (tool plan fallback). */
  change: z.enum(["atc", "manual"]).optional(),
});
export type Tool = z.infer<typeof ToolSchema>;

export const MaterialSchema = z.object({
  name: z.string(),
  thicknessMm: z.number().positive(),
  copperUm: z.number().positive().default(35),
});
export type Material = z.infer<typeof MaterialSchema>;

export const PathSchema = z.object({
  points: z.array(Point2Schema),
  closed: z.boolean().default(false),
});
export type Path = z.infer<typeof PathSchema>;

export const OperationSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("drill"),
    tool: z.number().int(),
    depth: z.number(),
    holes: z.array(Point2Schema),
    peckMm: z.number().positive().optional(),
  }),
  z.object({
    kind: z.literal("mill"),
    tool: z.number().int(),
    purpose: z.enum(["isolation", "outline", "pocket", "engrave", "slot"]),
    depth: z.number(),
    stepDown: z.number().positive().optional(),
    paths: z.array(PathSchema),
    tabs: z
      .object({ count: z.number().int(), width: z.number(), height: z.number() })
      .optional(),
  }),
  z.object({
    kind: z.literal("probe"),
    at: Point2Schema,
    setZeroAt: z.number().default(0),
  }),
  z.object({
    kind: z.literal("autolevel"),
    origin: Point2Schema,
    width: z.number().positive(),
    height: z.number().positive(),
    nx: z.number().int().min(2),
    ny: z.number().int().min(2),
  }),
  z.object({ kind: z.literal("gcode"), lines: z.array(z.string()) }),
]);
export type Operation = z.infer<typeof OperationSchema>;

export const JobSchema = z.object({
  name: z.string(),
  units: z.literal("mm").default("mm"),
  safeZ: z.number().default(3),
  clearanceZ: z.number().default(10),
  tools: z.array(ToolSchema).default([]),
  material: MaterialSchema.optional(),
  operations: z.array(OperationSchema),
});
export type Job = z.infer<typeof JobSchema>;
export type JobInput = z.input<typeof JobSchema>;

export const JobProgressSchema = z.object({
  jobId: z.string(),
  fraction: z.number().min(0).max(1),
  note: z.string().optional(),
  linesSent: z.number().int().optional(),
  linesTotal: z.number().int().optional(),
});
export type JobProgress = z.infer<typeof JobProgressSchema>;

export const JobResultSchema = z.object({
  ok: z.boolean(),
  linesSent: z.number().int(),
  linesTotal: z.number().int(),
  errors: z.array(z.string()).default([]),
  cancelled: z.boolean().default(false),
  /** A stop was sent but the machine did not confirm it: it may still be moving. Never a plain cancellation. */
  stopUnconfirmed: z.boolean().optional(),
  durationMs: z.number(),
});
export type JobResult = z.infer<typeof JobResultSchema>;
