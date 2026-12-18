/**
 * Safety gates applied BEFORE anything is sent to a machine: soft-limit / work-area checks on a
 * program, and the explicit opt-in required to talk to real hardware.
 */
import type { Travel, Vec3 } from "@fab-mill/protocol";
import { ToolError } from "./errors";
import { analyzeProgram, type ProgramBounds } from "./gcode";
import type { Transport } from "./transport";

export interface LimitViolation {
  axis: "x" | "y" | "z";
  value: number;
  min: number;
  max: number;
}

const EPS = 1e-6;

export function checkBoundsWithinTravel(bounds: ProgramBounds, travel: Travel): LimitViolation[] {
  const out: LimitViolation[] = [];
  for (const axis of ["x", "y", "z"] as const) {
    const b = bounds.machine[axis];
    if (!b) continue;
    const r = travel[axis];
    if (b.min < r.min - EPS) out.push({ axis, value: b.min, min: r.min, max: r.max });
    if (b.max > r.max + EPS) out.push({ axis, value: b.max, min: r.min, max: r.max });
  }
  return out;
}

/** Throws ToolError("precondition") if the program would leave the machine's travel. */
export function assertProgramWithinLimits(
  lines: string[],
  travel: Travel,
  opts: { workOffset?: Vec3; start?: Vec3 } = {},
): ProgramBounds {
  const bounds = analyzeProgram(lines, opts);
  const violations = checkBoundsWithinTravel(bounds, travel);
  if (violations.length > 0) {
    const v = violations[0]!;
    throw new ToolError(
      "precondition",
      `soft limit: program reaches ${v.axis.toUpperCase()}=${v.value.toFixed(3)} outside [${v.min}, ${v.max}]`,
      { violations },
    );
  }
  return bounds;
}

/** Point check used by jog and single moves. */
export function assertPointWithinTravel(p: Partial<Vec3>, travel: Travel): void {
  for (const axis of ["x", "y", "z"] as const) {
    const v = p[axis];
    if (v === undefined) continue;
    const r = travel[axis];
    if (v < r.min - EPS || v > r.max + EPS) {
      throw new ToolError(
        "precondition",
        `soft limit: ${axis.toUpperCase()}=${v.toFixed(3)} outside [${r.min}, ${r.max}]`,
      );
    }
  }
}

/** Hardware transports must be explicitly allowed by the caller (CLI flag / bridge request). */
export function assertHardwareAllowed(transport: Transport, allowHardware: boolean): void {
  if (transport.hardware && !allowHardware) {
    throw new ToolError(
      "precondition",
      `transport "${transport.kind}" reaches real hardware; pass allowHardware (CLI: --allow-hardware) to opt in`,
    );
  }
}
