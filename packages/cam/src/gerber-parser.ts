/**
 * RS-274X (extended Gerber) parser. Turns the command stream into a flat list of graphic objects
 * (flashes, strokes, regions) in millimetres, each tagged with its polarity. Geometry rendering is
 * done separately (gerber-render.ts) so the parser stays a pure text-to-data step. Unsupported
 * commands are reported as warnings rather than thrown.
 */
import type { Point2 } from "@fab-mill/protocol";
import { dist } from "./geometry";
import {
  instantiateMacro,
  parseMacro,
  type MacroPrimitive,
  type MacroTemplate,
} from "./aperture-macro";

export type Aperture =
  | { kind: "circle"; diameter: number; hole?: number }
  | { kind: "rect"; width: number; height: number; hole?: number }
  | { kind: "obround"; width: number; height: number; hole?: number }
  | { kind: "polygon"; diameter: number; vertices: number; rotation: number; hole?: number }
  | { kind: "macro"; name: string; primitives: MacroPrimitive[] };

export type Segment =
  | { kind: "line"; from: Point2; to: Point2 }
  | { kind: "arc"; from: Point2; to: Point2; center: Point2; clockwise: boolean };

export type GerberObject =
  | { kind: "flash"; aperture: number; at: Point2; dark: boolean }
  | { kind: "stroke"; aperture: number; segments: Segment[]; dark: boolean }
  | { kind: "region"; contours: Segment[][]; dark: boolean };

export interface GerberLayer {
  /** Output is always millimetres. */
  units: "mm";
  /** Units declared by the file (%MO / G70 / G71). */
  sourceUnits: "mm" | "in";
  apertures: Map<number, Aperture>;
  objects: GerberObject[];
  warnings: string[];
}

interface Format {
  intDigits: number;
  decDigits: number;
  omitTrailing: boolean;
}

/** Split the file into word commands and extended (%...%) blocks. */
function* blocks(text: string): Generator<{ ext: boolean; body: string }> {
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i]!;
    if (c === "%") {
      const end = text.indexOf("%", i + 1);
      const stop = end < 0 ? n : end;
      yield { ext: true, body: text.slice(i + 1, stop) };
      i = stop + 1;
    } else if (c === "\n" || c === "\r" || c === " " || c === "\t") {
      i++;
    } else {
      const end = text.indexOf("*", i);
      const stop = end < 0 ? n : end;
      yield { ext: false, body: text.slice(i, stop).replace(/[\r\n]/g, "") };
      i = stop + 1;
    }
  }
}

export function parseGerber(text: string): GerberLayer {
  const warnings: string[] = [];
  const warned = new Set<string>();
  const warn = (msg: string): void => {
    if (!warned.has(msg)) {
      warned.add(msg);
      warnings.push(msg);
    }
  };

  const apertures = new Map<number, Aperture>();
  const macros = new Map<string, MacroTemplate>();
  const objects: GerberObject[] = [];
  let format: Format = { intDigits: 3, decDigits: 6, omitTrailing: false };
  let formatSeen = false;
  let unitScale = 1; // file units -> mm
  let sourceUnits: "mm" | "in" = "mm";
  let unitsSeen = false;
  let dark = true;
  let current: number | null = null;
  let interp: "linear" | "cw" | "ccw" = "linear";
  let multiQuadrant = true;
  let modalD = 2;
  let pos: Point2 = { x: 0, y: 0 };
  let stroke: Extract<GerberObject, { kind: "stroke" }> | null = null;
  let region: Segment[][] | null = null;
  let contour: Segment[] | null = null;
  let stepRepeat: { start: number; nx: number; ny: number; dx: number; dy: number } | null = null;

  const parseCoord = (raw: string): number => {
    if (raw.includes(".")) return Number(raw) * unitScale;
    let sign = 1;
    let digits = raw;
    if (digits.startsWith("-") || digits.startsWith("+")) {
      if (digits.startsWith("-")) sign = -1;
      digits = digits.slice(1);
    }
    if (format.omitTrailing) digits = digits.padEnd(format.intDigits + format.decDigits, "0");
    return ((sign * Number(digits)) / 10 ** format.decDigits) * unitScale;
  };

  const closeRegionContour = (): void => {
    if (region && contour && contour.length > 0) region.push(contour);
    contour = null;
  };

  const endStepRepeat = (): void => {
    if (!stepRepeat) return;
    const { start, nx, ny, dx, dy } = stepRepeat;
    const block = objects.slice(start);
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        if (i === 0 && j === 0) continue;
        for (const obj of block) objects.push(translateObject(obj, i * dx, j * dy));
      }
    }
    stepRepeat = null;
  };

  const handleExtended = (body: string): void => {
    const cmd = body.slice(0, 2);
    const parts = body.split("*").map((s) => s.replace(/[\r\n]/g, ""));
    const first = (parts[0] ?? "").trim();
    switch (cmd) {
      case "FS": {
        const m = /^FS([LTD]?)([AI]?)(?:N\d+)?(?:G\d+)?X(\d)(\d)Y(\d)(\d)/.exec(first);
        if (!m) {
          warn(`unparsed format statement ${first}`);
          return;
        }
        if (m[2] === "I")
          warn("incremental coordinates (FS..I) are not supported; treated as absolute");
        format = { intDigits: Number(m[3]), decDigits: Number(m[4]), omitTrailing: m[1] === "T" };
        formatSeen = true;
        return;
      }
      case "MO":
        if (first.startsWith("MOIN")) {
          unitScale = 25.4;
          sourceUnits = "in";
        } else {
          unitScale = 1;
          sourceUnits = "mm";
        }
        unitsSeen = true;
        return;
      case "AD":
        defineAperture(first);
        return;
      case "AM": {
        const name = first.slice(2).trim();
        macros.set(name, parseMacro(name, parts.slice(1)));
        return;
      }
      case "LP":
        dark = first[2] !== "C";
        stroke = null;
        return;
      case "SR": {
        endStepRepeat();
        const m = /X(\d+)Y(\d+)I([-\d.]+)J([-\d.]+)/.exec(first);
        if (m) {
          const nx = Number(m[1]);
          const ny = Number(m[2]);
          if (nx > 1 || ny > 1) {
            stepRepeat = {
              start: objects.length,
              nx,
              ny,
              dx: Number(m[3]) * unitScale,
              dy: Number(m[4]) * unitScale,
            };
          }
        }
        stroke = null;
        return;
      }
      case "TF":
      case "TA":
      case "TO":
      case "TD":
      case "IN":
      case "LN":
        return;
      case "LM":
      case "LR":
      case "LS":
        if (!/^(LMN|LR0(\.0*)?|LS1(\.0*)?)$/.test(first))
          warn(`aperture transformation %${first}% is not supported and was ignored`);
        return;
      case "AB":
        warn("block apertures (%AB) are not supported");
        return;
      case "IP":
        if (first.includes("NEG")) warn("negative image polarity (%IPNEG) is not supported");
        return;
      case "OF":
      case "SF":
      case "MI":
      case "IR":
      case "AS":
        if (!/^(OFA0B0|SFA1B1|MIA0B0|IR0|ASAXBY)$/.test(first.replace(/\.0+/g, "")))
          warn(`deprecated image parameter %${first}% ignored`);
        return;
      default:
        warn(`unknown extended command %${first}%`);
    }
  };

  const defineAperture = (first: string): void => {
    const m = /^ADD(\d+)([A-Za-z_.$][\w.$\-]*)(?:,(.*))?$/.exec(first);
    if (!m) {
      warn(`unparsed aperture definition ${first}`);
      return;
    }
    const code = Number(m[1]);
    const name = m[2] ?? "";
    const params = (m[3] ?? "")
      .split("X")
      .filter((s) => s !== "")
      .map(Number);
    const p = (i: number): number => params[i] ?? 0;
    const hole = (i: number): { hole?: number } =>
      params.length > i && p(i) > 0 ? { hole: p(i) * unitScale } : {};
    switch (name) {
      case "C":
        apertures.set(code, { kind: "circle", diameter: p(0) * unitScale, ...hole(1) });
        return;
      case "R":
        apertures.set(code, {
          kind: "rect",
          width: p(0) * unitScale,
          height: p(1) * unitScale,
          ...hole(2),
        });
        return;
      case "O":
        apertures.set(code, {
          kind: "obround",
          width: p(0) * unitScale,
          height: p(1) * unitScale,
          ...hole(2),
        });
        return;
      case "P":
        apertures.set(code, {
          kind: "polygon",
          diameter: p(0) * unitScale,
          vertices: Math.round(p(1)),
          rotation: p(2),
          ...hole(3),
        });
        return;
      default: {
        const template = macros.get(name);
        if (!template) {
          warn(`aperture D${code} uses undefined macro ${name}`);
          return;
        }
        const primitives = instantiateMacro(template, params, unitScale, warn);
        apertures.set(code, { kind: "macro", name, primitives });
      }
    }
  };

  const handleWord = (body: string): void => {
    if (body.startsWith("G04") || body.startsWith("G4 ")) return;
    let rest = body;
    // G codes (there can be one at the start, possibly combined with coordinates).
    for (;;) {
      const g = /^G0*(\d+)/.exec(rest);
      if (!g) break;
      rest = rest.slice(g[0].length);
      const code = Number(g[1]);
      switch (code) {
        case 1:
          interp = "linear";
          break;
        case 2:
          interp = "cw";
          break;
        case 3:
          interp = "ccw";
          break;
        case 4:
          return;
        case 36:
          stroke = null;
          region = [];
          contour = null;
          break;
        case 37:
          closeRegionContour();
          if (region && region.length > 0) objects.push({ kind: "region", contours: region, dark });
          region = null;
          break;
        case 74:
          multiQuadrant = false;
          break;
        case 75:
          multiQuadrant = true;
          break;
        case 70:
          unitScale = 25.4;
          sourceUnits = "in";
          break;
        case 71:
          unitScale = 1;
          sourceUnits = "mm";
          break;
        case 54:
        case 55:
        case 90:
          break;
        case 91:
          warn("incremental mode (G91) is not supported");
          break;
        default:
          warn(`unsupported G code G${code}`);
      }
    }
    if (rest === "") return;
    if (/^M0*2$/.test(rest) || /^M0*0$/.test(rest) || /^M0*1$/.test(rest)) {
      endStepRepeat();
      return;
    }
    const dOnly = /^D0*(\d+)$/.exec(rest);
    if (dOnly) {
      const d = Number(dOnly[1]);
      if (d >= 10) {
        current = d;
        stroke = null;
        if (!apertures.has(d)) warn(`aperture D${d} selected but not defined`);
        return;
      }
      modalD = d;
      if (d !== 1) operate(d, pos, 0, 0);
      return;
    }
    const words =
      /^(?:X([+-]?[\d.]+))?(?:Y([+-]?[\d.]+))?(?:I([+-]?[\d.]+))?(?:J([+-]?[\d.]+))?(?:D0*(\d+))?$/.exec(
        rest,
      );
    if (!words) {
      warn(`unparsed command ${body}`);
      return;
    }
    const target: Point2 = {
      x: words[1] !== undefined ? parseCoord(words[1]) : pos.x,
      y: words[2] !== undefined ? parseCoord(words[2]) : pos.y,
    };
    const i = words[3] !== undefined ? parseCoord(words[3]) : 0;
    const j = words[4] !== undefined ? parseCoord(words[4]) : 0;
    if (words[5] !== undefined) modalD = Number(words[5]);
    operate(modalD, target, i, j);
  };

  const operate = (d: number, target: Point2, i: number, j: number): void => {
    if (d === 2) {
      stroke = null;
      if (region) {
        closeRegionContour();
      }
      pos = target;
      return;
    }
    if (d === 3) {
      stroke = null;
      if (region) warn("D03 flash inside a region ignored");
      else if (current === null) warn("flash without a selected aperture");
      else objects.push({ kind: "flash", aperture: current, at: target, dark });
      pos = target;
      return;
    }
    if (d !== 1) {
      warn(`unsupported operation D${d}`);
      return;
    }
    const seg = makeSegment(pos, target, i, j);
    pos = target;
    if (!seg) return;
    if (region) {
      if (!contour) contour = [];
      contour.push(seg);
      return;
    }
    if (current === null) {
      warn("draw without a selected aperture");
      return;
    }
    if (!stroke || stroke.aperture !== current || stroke.dark !== dark) {
      stroke = { kind: "stroke", aperture: current, segments: [], dark };
      objects.push(stroke);
    }
    stroke.segments.push(seg);
  };

  const makeSegment = (from: Point2, to: Point2, i: number, j: number): Segment | null => {
    if (interp === "linear") return { kind: "line", from, to };
    const clockwise = interp === "cw";
    if (multiQuadrant) {
      return { kind: "arc", from, to, center: { x: from.x + i, y: from.y + j }, clockwise };
    }
    // Single quadrant: I/J are unsigned; pick the sign combination giving a consistent <= 90 deg arc.
    let best: { c: Point2; err: number } | null = null;
    for (const sx of [1, -1]) {
      for (const sy of [1, -1]) {
        const c = { x: from.x + sx * Math.abs(i), y: from.y + sy * Math.abs(j) };
        const r0 = dist(from, c);
        const r1 = dist(to, c);
        const a0 = Math.atan2(from.y - c.y, from.x - c.x);
        const a1 = Math.atan2(to.y - c.y, to.x - c.x);
        let sweep = clockwise ? a0 - a1 : a1 - a0;
        while (sweep < 0) sweep += 2 * Math.PI;
        while (sweep >= 2 * Math.PI) sweep -= 2 * Math.PI;
        if (sweep > Math.PI / 2 + 1e-6) continue;
        const err = Math.abs(r0 - r1);
        if (!best || err < best.err) best = { c, err };
      }
    }
    if (!best) return { kind: "line", from, to };
    if (dist(from, to) < 1e-9) return null; // zero-length single-quadrant arc is a no-op
    return { kind: "arc", from, to, center: best.c, clockwise };
  };

  for (const block of blocks(text)) {
    if (block.ext) handleExtended(block.body);
    else handleWord(block.body.trim());
  }
  if (region) warn("unterminated region (missing G37)");
  endStepRepeat();
  if (!formatSeen) warn("no %FS format statement; assumed leading-zero omission, 3.6 digits");
  if (!unitsSeen) warn("no %MO units statement; assumed millimetres");

  return { units: "mm", sourceUnits, apertures, objects, warnings };
}

function translateSegment(s: Segment, dx: number, dy: number): Segment {
  const t = (p: Point2): Point2 => ({ x: p.x + dx, y: p.y + dy });
  return s.kind === "line"
    ? { kind: "line", from: t(s.from), to: t(s.to) }
    : { kind: "arc", from: t(s.from), to: t(s.to), center: t(s.center), clockwise: s.clockwise };
}

function translateObject(o: GerberObject, dx: number, dy: number): GerberObject {
  switch (o.kind) {
    case "flash":
      return { ...o, at: { x: o.at.x + dx, y: o.at.y + dy } };
    case "stroke":
      return { ...o, segments: o.segments.map((s) => translateSegment(s, dx, dy)) };
    case "region":
      return { ...o, contours: o.contours.map((c) => c.map((s) => translateSegment(s, dx, dy))) };
  }
}
