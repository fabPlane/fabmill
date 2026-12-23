/** Wire format of the job server (`/v1`). Clients such as fabDesk validate against these. */
import { z } from "zod/v4";
import { MachineStateSchema, Vec3Schema } from "@fab-mill/protocol";

/**
 * preparing    CAM and the pre-flight simulation are running
 * held         ready, but someone has to release it before it runs
 * queued       runs as soon as the machine is free
 * running      streaming to the machine
 * paused       feed hold, or the machine is waiting for the operator (e.g. a manual tool change)
 * interrupted  the server or the machine link went away mid-job; never resumed automatically
 */
export const JobStateSchema = z.enum([
  "preparing",
  "held",
  "queued",
  "running",
  "paused",
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);
export type JobState = z.infer<typeof JobStateSchema>;

export const ServerJobSchema = z.object({
  id: z.string(),
  /** Chosen by the client, so a retried upload finds the first one instead of adding a second. */
  clientJobId: z.string().optional(),
  name: z.string(),
  source: z.enum(["gerber", "gcode"]),
  state: JobStateSchema,
  progress: z.number().min(0).max(1),
  note: z.string().optional(),
  error: z.string().optional(),
  warnings: z.array(z.string()),
  lines: z.number().int().optional(),
  /** Machine time from the pre-flight simulation. */
  estimateSeconds: z.number().optional(),
  createdAt: z.string(),
  startedAt: z.string().optional(),
  finishedAt: z.string().optional(),
});
export type ServerJob = z.infer<typeof ServerJobSchema>;

export const ServerInfoSchema = z.object({
  id: z.string(),
  name: z.string(),
  version: z.string(),
  startedAt: z.string(),
  machine: z.object({
    label: z.string(),
    kind: z.literal("simulator"),
    preset: z.string(),
    connected: z.boolean(),
    state: MachineStateSchema,
    mpos: Vec3Schema.optional(),
    wpos: Vec3Schema.optional(),
    feed: z.number().optional(),
    spindleRpm: z.number().optional(),
    tool: z.number().int().optional(),
    alarm: z.string().optional(),
  }),
  /** New jobs wait for a release on the server's own computer. */
  holdJobs: z.boolean(),
  activeJobId: z.string().nullable(),
});
export type ServerInfo = z.infer<typeof ServerInfoSchema>;

/** Reply to `POST /v1/pair` and `GET /v1/pair/:id`. The token is there once the request is approved. */
export const PairingReplySchema = z.object({
  id: z.string(),
  code: z.string(),
  state: z.enum(["pending", "approved", "denied"]),
  expiresAt: z.string(),
  token: z.string().optional(),
  name: z.string().optional(),
});
export type PairingReply = z.infer<typeof PairingReplySchema>;

export const isFinished = (s: JobState): boolean =>
  s === "completed" || s === "failed" || s === "cancelled" || s === "interrupted";
