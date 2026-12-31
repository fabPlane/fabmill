/**
 * ToolError: the single error type that crosses package boundaries. Codes match fabDesk so the
 * bridge can forward them verbatim.
 */
import type { ToolErrorCode, ToolErrorPayload } from "@fab-mill/protocol";

export class ToolError extends Error {
  readonly code: ToolErrorCode;
  readonly details: unknown;

  constructor(code: ToolErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = "ToolError";
    this.code = code;
    this.details = details;
  }

  toPayload(): ToolErrorPayload {
    return {
      code: this.code,
      message: this.message,
      ...(this.details !== undefined ? { details: this.details } : {}),
    };
  }
}

export function isToolError(err: unknown): err is ToolError {
  return err instanceof ToolError;
}

/** True when a stop was sent but not confirmed, so the outcome must not be shown as a cancellation. */
export function isStopUnconfirmed(err: unknown): boolean {
  return err instanceof ToolError && (err.details as { stopUnconfirmed?: unknown } | null | undefined)?.stopUnconfirmed === true;
}

/** Normalise anything thrown into a ToolError (unknown errors become "internal"). */
export function toToolError(err: unknown): ToolError {
  if (err instanceof ToolError) return err;
  if (err instanceof Error && err.name === "AbortError") return new ToolError("cancelled", err.message);
  return new ToolError("internal", err instanceof Error ? err.message : String(err));
}
