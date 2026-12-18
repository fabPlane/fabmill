/**
 * Destructive-command gate: EEPROM tool-data erase, factory config reset,
 * firmware uploads and limit/homing-check overrides are refused unless the driver was created
 * with `allowDangerous: true`.
 */
import { ToolError } from "@fab-mill/core";

interface DangerRule {
  test: (line: string) => boolean;
  why: string;
}

const mCode = (line: string, code: string) =>
  new RegExp(`(^|[^0-9.A-Z])M0*${code.replace(".", "\\.")}(?![0-9.])`, "i").test(line);

const RULES: DangerRule[] = [
  { test: (l) => mCode(l, "498.2"), why: "M498.2 erases the tool EEPROM" },
  { test: (l) => mCode(l, "885"), why: "M885 disables the hard endstops" },
  { test: (l) => mCode(l, "887"), why: "M887 disables the homed-before-move check" },
  { test: (l) => /^\s*config-default\b/i.test(l), why: "config-default resets the machine configuration" },
  { test: (l) => /^\s*config-restore\b/i.test(l), why: "config-restore replaces the machine configuration" },
  {
    test: (l) => /^\s*(upload|download)\b.*firmware/i.test(l) || /firmware[^\s]*\.bin/i.test(l),
    why: "firmware upload can brick the controller",
  },
];

/** Returns the reason a line is considered dangerous, or null. */
export function dangerousReason(line: string): string | null {
  const clean = line.replace(/\([^)]*\)/g, " ").replace(/;.*$/, "");
  for (const r of RULES) if (r.test(clean)) return r.why;
  return null;
}

export function assertNotDangerous(lines: string[], allowDangerous: boolean): void {
  if (allowDangerous) return;
  for (const l of lines) {
    const why = dangerousReason(l);
    if (why) {
      throw new ToolError("precondition", `refused: ${why} ("${l.trim()}"); create the driver with allowDangerous to permit it`);
    }
  }
}
