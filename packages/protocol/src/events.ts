/** machine.* and job.* events streamed by the bridge over SSE. */
import { z } from "zod/v4";
import { MachineStatusSchema } from "./machine";

export const MachineEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("machine.connected"), sessionId: z.string(), driver: z.string() }),
  z.object({ type: z.literal("machine.disconnected"), sessionId: z.string() }),
  z.object({
    type: z.literal("machine.status"),
    sessionId: z.string(),
    status: MachineStatusSchema,
  }),
  z.object({
    type: z.literal("machine.alarm"),
    sessionId: z.string(),
    code: z.string(),
    message: z.string(),
  }),
  z.object({
    type: z.literal("machine.message"),
    sessionId: z.string(),
    level: z.enum(["info", "warn", "error"]),
    text: z.string(),
  }),
  z.object({
    type: z.literal("machine.progress"),
    sessionId: z.string(),
    jobId: z.string(),
    fraction: z.number(),
    note: z.string().optional(),
  }),
  z.object({
    type: z.literal("machine.job"),
    sessionId: z.string(),
    jobId: z.string(),
    phase: z.enum(["started", "completed", "failed", "cancelled"]),
    error: z.string().optional(),
  }),
]);
export type MachineEvent = z.infer<typeof MachineEventSchema>;
export type MachineEventType = MachineEvent["type"];

/** Event without the session id: what a driver emits; the bridge stamps the session on. */
export type DriverEvent =
  | { type: "status"; status: z.infer<typeof MachineStatusSchema> }
  | { type: "alarm"; code: string; message: string }
  | { type: "message"; level: "info" | "warn" | "error"; text: string }
  | { type: "progress"; jobId: string; fraction: number; note?: string };
