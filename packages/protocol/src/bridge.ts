/** Bridge HTTP request/response envelopes (shared by @fab-mill/bridge and @fab-mill/client). */
import { z } from "zod/v4";
import { ToolErrorPayloadSchema } from "./errors";

export const ToolAnnotationsSchema = z.object({
  readOnlyHint: z.boolean().default(false),
  destructiveHint: z.boolean().default(false),
  openWorldHint: z.boolean().default(false),
});
export type ToolAnnotations = z.infer<typeof ToolAnnotationsSchema>;

export const ToolDescriptorSchema = z.object({
  name: z.string().regex(/^[a-z][a-z0-9_]*$/),
  toolset: z.string(),
  description: z.string(),
  annotations: ToolAnnotationsSchema,
  localOnly: z.boolean(),
  longRunning: z.boolean(),
  inputSchema: z.record(z.string(), z.unknown()),
});
export type ToolDescriptor = z.infer<typeof ToolDescriptorSchema>;

export const ToolCallResponseSchema = z.union([
  z.object({ ok: z.literal(true), result: z.unknown() }),
  z.object({ ok: z.literal(false), error: ToolErrorPayloadSchema }),
]);
export type ToolCallResponse = z.infer<typeof ToolCallResponseSchema>;

export const ConnectRequestSchema = z.object({
  driver: z.enum(["grbl", "carvera", "lpkf"]),
  transport: z.discriminatedUnion("kind", [
    z.object({
      kind: z.literal("simulator"),
      preset: z.string().default("fabmill-v1"),
      protocol: z.enum(["grbl", "text", "makera", "lpkf"]).optional(),
    }),
    z.object({ kind: z.literal("tcp"), host: z.string(), port: z.number().int() }),
    z.object({ kind: z.literal("serial"), path: z.string(), baudRate: z.number().int() }),
  ]),
  /** Must be true for any transport that reaches real hardware (tcp / serial). */
  allowHardware: z.boolean().default(false),
  /** ProtoMat model. Required for LPKF hardware sessions; simulator sessions use the preset when omitted. */
  model: z.enum(["S62", "S63", "S64", "S103", "S104"]).optional(),
});
export type ConnectRequest = z.infer<typeof ConnectRequestSchema>;
export type ConnectRequestInput = z.input<typeof ConnectRequestSchema>;

export const SessionInfoSchema = z.object({
  sessionId: z.string(),
  driver: z.string(),
  transport: z.string(),
  model: z.string(),
  connectedAt: z.string(),
});
export type SessionInfo = z.infer<typeof SessionInfoSchema>;

export const HealthSchema = z.object({
  ok: z.literal(true),
  name: z.literal("fab-mill-bridge"),
  version: z.string(),
  sessions: z.number().int(),
});
export type Health = z.infer<typeof HealthSchema>;
