/**
 * Minimal G-code tooling shared by drivers: a word tokenizer and a static bounds analyser used for
 * pre-flight safety checks. The simulator has its own full interpreter; this one only needs to know
 * where a program will move.
 */
import type { Vec3 } from "@fab-mill/protocol";

export interface GcodeWord {
  letter: string;
  value: number;
  /** Original text of the number (keeps "38.2" distinct from 38.20000001). */
  text: string;
}

export interface ParsedLine {
  raw: string;
  words: GcodeWord[];
  comments: string[];
  /** Non-G-code system command such as "$H" or "$X" (Grbl style). */
  system?: string;
}

const WORD_RE = /([A-Za-z])\s*([-+]?(?:\d+\.?\d*|\.\d+))/g;

/** Tokenise one line. Strips "( ... )" and "; ..." comments, keeps them in `comments`. */
export function parseGcodeLine(raw: string): ParsedLine {
  const comments: string[] = [];
  let body = raw.replace(/\(([^)]*)\)/g, (_m, c: string) => {
    comments.push(c.trim());
    return " ";
  });
  const semi = body.indexOf(";");
  if (semi >= 0) {
    comments.push(body.slice(semi + 1).trim());
    body = body.slice(0, semi);
  }
  body = body.trim();
  if (body.startsWith("$")) return { raw, words: [], comments, system: body };
  const words: GcodeWord[] = [];
  for (const m of body.matchAll(WORD_RE)) {
    words.push({ letter: m[1]!.toUpperCase(), value: Number(m[2]), text: m[2]! });
  }
  return { raw, words, comments };
}

/** Strip comments/whitespace; returns "" for comment-only lines. */
export function cleanLine(raw: string): string {
  return raw
    .replace(/\(([^)]*)\)/g, "")
    .replace(/;.*$/, "")
    .trim();
}

export function wordValue(line: ParsedLine, letter: string): number | undefined {
  return line.words.find((w) => w.letter === letter)?.value;
}

export function hasWord(line: ParsedLine, letter: string, value?: number): boolean {
  return line.words.some(
    (w) => w.letter === letter && (value === undefined || Math.abs(w.value - value) < 1e-6),
  );
}

export interface AxisBounds {
  min: number;
  max: number;
}

export interface ProgramBounds {
  /** Machine-coordinate bounds of every analysable move, per axis (undefined: never moved). */
  machine: Partial<Record<"x" | "y" | "z", AxisBounds>>;
  /** Work-coordinate bounds (as written in the program, in mm). */
  work: Partial<Record<"x" | "y" | "z", AxisBounds>>;
  /** Axes whose machine position could not be derived (e.g. after G10 L20 or a probe). */
  unknownAxes: Array<"x" | "y" | "z">;
  moves: number;
}

export interface AnalyzeOptions {
  /** G54 work offset (machine = work + offset). Defaults to zero. */
  workOffset?: Vec3;
  /** Machine position at program start. */
  start?: Vec3;
}

type AxisKey = "x" | "y" | "z";
const AXES: AxisKey[] = ["x", "y", "z"];

/**
 * Statically walk a program and compute the envelope it moves through. Handles G20/G21,
 * G90/G91, G53, G10 L2, G2/G3 (sampled), and marks axes unknown after G10 L20 / probing.
 */
export function analyzeProgram(lines: string[], opts: AnalyzeOptions = {}): ProgramBounds {
  const offset: Record<AxisKey, number | null> = {
    x: opts.workOffset?.x ?? 0,
    y: opts.workOffset?.y ?? 0,
    z: opts.workOffset?.z ?? 0,
  };
  const pos: Record<AxisKey, number | null> = {
    x: opts.start?.x ?? null,
    y: opts.start?.y ?? null,
    z: opts.start?.z ?? null,
  };
  const machine: ProgramBounds["machine"] = {};
  const work: ProgramBounds["work"] = {};
  const unknown = new Set<AxisKey>();
  let absolute = true;
  let scale = 1;
  let motion = 0;
  let moves = 0;

  const grow = (b: ProgramBounds["machine"], axis: AxisKey, v: number): void => {
    const cur = b[axis];
    if (!cur) b[axis] = { min: v, max: v };
    else {
      cur.min = Math.min(cur.min, v);
      cur.max = Math.max(cur.max, v);
    }
  };

  for (const raw of lines) {
    const line = parseGcodeLine(raw);
    if (line.system) {
      if (/^\$H/i.test(line.system)) for (const a of AXES) pos[a] = null;
      continue;
    }
    const gs = line.words.filter((w) => w.letter === "G").map((w) => w.value);
    const ms = line.words.filter((w) => w.letter === "M").map((w) => w.value);
    for (const g of gs) {
      if (g === 20) scale = 25.4;
      else if (g === 21) scale = 1;
      else if (g === 90) absolute = true;
      else if (g === 91) absolute = false;
      else if (g === 0 || g === 1 || g === 2 || g === 3) motion = g;
    }
    const isG10 = gs.includes(10);
    if (isG10) {
      const l = wordValue(line, "L");
      for (const a of AXES) {
        const v = wordValue(line, a.toUpperCase());
        if (v === undefined) continue;
        if (l === 2) offset[a] = v * scale;
        else {
          offset[a] = null;
          unknown.add(a);
        }
      }
      continue;
    }
    // Commands after which the controller's position is not statically known.
    const sync =
      gs.some((g) => (g >= 38 && g < 39) || g === 28 || g === 30 || g === 32) || ms.includes(6);
    if (sync) {
      for (const a of AXES) pos[a] = null;
      continue;
    }
    if (gs.includes(92)) {
      for (const a of AXES) if (wordValue(line, a.toUpperCase()) !== undefined) unknown.add(a);
      continue;
    }
    const g53 = gs.includes(53);
    const target: Record<AxisKey, number | null> = { ...pos };
    let moved = false;
    for (const a of AXES) {
      const v = wordValue(line, a.toUpperCase());
      if (v === undefined) continue;
      moved = true;
      const mm = v * scale;
      if (g53) target[a] = mm;
      else if (absolute) {
        const off = offset[a];
        target[a] = off === null ? null : mm + off;
        if (off === null) unknown.add(a);
        grow(work, a, mm);
      } else {
        const p = pos[a];
        target[a] = p === null ? null : p + mm;
      }
    }
    if (!moved) continue;
    moves++;
    if ((motion === 2 || motion === 3) && !g53) {
      const i = (wordValue(line, "I") ?? 0) * scale;
      const j = (wordValue(line, "J") ?? 0) * scale;
      const sx = pos.x;
      const sy = pos.y;
      if (sx !== null && sy !== null && target.x !== null && target.y !== null) {
        const cx = sx + i;
        const cy = sy + j;
        const r = Math.hypot(i, j);
        // Conservative: include the full circle box around the centre.
        grow(machine, "x", cx - r);
        grow(machine, "x", cx + r);
        grow(machine, "y", cy - r);
        grow(machine, "y", cy + r);
      }
    }
    for (const a of AXES) {
      const t = target[a];
      if (t !== null) grow(machine, a, t);
      pos[a] = t;
    }
  }
  return { machine, work, unknownAxes: [...unknown], moves };
}
