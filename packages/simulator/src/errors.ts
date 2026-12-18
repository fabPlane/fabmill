/**
 * Error and alarm codes the simulator reports. Numbers follow Grbl 1.1 where Grbl has an
 * equivalent; codes >= 70 are fab_mill simulator extensions (documented in STATUS.md).
 * Carvera halt reasons (status field H:) are mapped alongside.
 */

export const ERROR_TEXT: Record<number, string> = {
  1: "G-code words consist of a letter and a value. Letter was not found.",
  2: "Numeric value format is not valid or missing an expected value.",
  3: "Grbl '$' system command was not recognized or supported.",
  8: "Grbl '$' command can only be used when Grbl is IDLE.",
  9: "G-code locked out during alarm or jog state.",
  15: "Jog target exceeds machine travel. Command ignored.",
  16: "Jog command with no '=' or contains prohibited g-code.",
  20: "Unsupported or invalid g-code command found in block.",
  22: "Feed rate has not yet been set or is undefined.",
  26: "No axis words found in block for G-code command or current modal state which requires them.",
  28: "A G-code command implicitly or explicitly requires XYZ axis words in the block, but none were detected.",
  33: "The motion command has an invalid target (arc geometry).",
  37: "Tool number is not valid (no such tool in the rack).",
};

export interface AlarmInfo {
  code: number;
  text: string;
  /** Carvera halt reason equivalent. */
  halt: number;
}

export const ALARMS = {
  hardLimit: { code: 1, text: "Hard limit triggered", halt: 21 },
  softLimit: { code: 2, text: "Soft limit: target exceeds machine travel", halt: 10 },
  abortCycle: { code: 3, text: "Reset while in motion; position may be lost", halt: 1 },
  probeInitial: { code: 4, text: "Probe fail: probe not in expected initial state", halt: 3 },
  probeFail: { code: 5, text: "Probe fail: no contact within travel", halt: 3 },
  homingFail: { code: 9, text: "Homing fail", halt: 2 },
  estop: { code: 10, text: "Emergency stop (M112)", halt: 13 },
  atcTool: { code: 70, text: "ATC: tool not in rack", halt: 6 },
  atcCalibrate: { code: 71, text: "ATC: tool setter did not trigger", halt: 4 },
} satisfies Record<string, AlarmInfo>;

export class GcodeError extends Error {
  constructor(readonly code: number, message?: string) {
    super(message ?? ERROR_TEXT[code] ?? `error ${code}`);
  }
}

export class AlarmRaised extends Error {
  constructor(readonly alarm: AlarmInfo) {
    super(alarm.text);
  }
}
