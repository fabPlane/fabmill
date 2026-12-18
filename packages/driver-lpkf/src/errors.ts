/**
 * SMCU4 error replies: the token `E<n>;` (signed short) is [C]; the number → text
 * mapping is mostly [U]. The partial table below mixes the one confirmed host-side code (173,
 * read timeout) with provisional numbers used by packages/simulator. Each entry carries
 * its confidence label. TODO(hardware-verify): complete the table on hardware.
 */
import { ToolError } from "@fab-mill/core";
import type { ToolErrorCode } from "@fab-mill/protocol";

export interface Smcu4ErrorInfo {
  text: string;
  label: "C" | "I" | "U";
  code: ToolErrorCode;
}

export const SMCU4_ERRORS: Record<number, Smcu4ErrorInfo> = {
  [-2]: { text: "telegram CRC error (provisional NAK)", label: "U", code: "unavailable" },
  [-1]: { text: "telegram format error (provisional NAK)", label: "U", code: "unavailable" },
  1: { text: "unknown command / syntax error", label: "U", code: "invalid_args" },
  9: { text: "command locked out during alarm", label: "U", code: "precondition" },
  15: { text: "target exceeds machine travel", label: "U", code: "precondition" },
  20: { text: "unsupported or invalid command", label: "U", code: "invalid_args" },
  102: { text: "alarm: soft limit", label: "U", code: "precondition" },
  103: { text: "alarm: stopped while moving, position may be lost", label: "U", code: "precondition" },
  170: { text: "alarm: tool not in magazine", label: "U", code: "precondition" },
  173: { text: "read timeout (no reply within 2000 ms)", label: "C", code: "unavailable" },
};

export function smcu4ErrorText(n: number): string {
  const e = SMCU4_ERRORS[n];
  return e ? `${e.text} [${e.label}]` : `SMCU4 error ${n} [U]`;
}

/** Build the ToolError for an `E<n>` reply. */
export function smcu4Error(n: number, context?: string): ToolError {
  const e = SMCU4_ERRORS[n];
  const msg = `LPKF E${n}: ${smcu4ErrorText(n)}${context ? ` (${context})` : ""}`;
  return new ToolError(e?.code ?? "internal", msg, { lpkfError: n });
}

/** The 173 read-timeout error. */
export function readTimeoutError(context: string): ToolError {
  return smcu4Error(173, context);
}
