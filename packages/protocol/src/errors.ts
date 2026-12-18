/**
 * Error codes shared by every fab_mill package. They mirror fabDesk's ToolError codes so a
 * bridge error can be surfaced to fabDesk without translation.
 */
import { z } from "zod/v4";

export const ToolErrorCodeSchema = z.enum([
  "invalid_args",
  "not_found",
  "precondition",
  "cancelled",
  "unavailable",
  "internal",
]);
export type ToolErrorCode = z.infer<typeof ToolErrorCodeSchema>;

export const ToolErrorPayloadSchema = z.object({
  code: ToolErrorCodeSchema,
  message: z.string(),
  details: z.unknown().optional(),
});
export type ToolErrorPayload = z.infer<typeof ToolErrorPayloadSchema>;
