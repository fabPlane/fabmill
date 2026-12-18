/** Unit conversions. Internally everything is millimetres; integers in µm where exactness matters. */

export type LengthUnit = "mm" | "um" | "inch";

export const MM_PER_INCH = 25.4;

export function toMm(value: number, unit: LengthUnit): number {
  switch (unit) {
    case "mm":
      return value;
    case "um":
      return value / 1000;
    case "inch":
      return value * MM_PER_INCH;
  }
}

export function fromMm(mm: number, unit: LengthUnit): number {
  switch (unit) {
    case "mm":
      return mm;
    case "um":
      return mm * 1000;
    case "inch":
      return mm / MM_PER_INCH;
  }
}

/** mm → integer micrometres (rounded). */
export function mmToUm(mm: number): number {
  return Math.round(mm * 1000);
}

export function umToMm(um: number): number {
  return um / 1000;
}

/** mm → integer motor steps for a given resolution. */
export function mmToSteps(mm: number, stepsPerMm: number): number {
  return Math.round(mm * stepsPerMm);
}

export function stepsToMm(steps: number, stepsPerMm: number): number {
  return steps / stepsPerMm;
}

/** Format a number for G-code: fixed decimals with trailing zeros trimmed. */
export function fmt(n: number, decimals = 4): string {
  if (!Number.isFinite(n)) throw new RangeError(`cannot format ${n}`);
  const s = n.toFixed(decimals);
  const t = s.includes(".") ? s.replace(/0+$/, "").replace(/\.$/, "") : s;
  return t === "-0" ? "0" : t;
}
