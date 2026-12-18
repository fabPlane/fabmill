/**
 * Excellon drill file parser (the subset common EDA exporters emit). Everything is
 * converted to millimetres. Zero-suppression follows the usual convention: "LZ" means leading
 * zeros are kept (so trailing zeros are dropped and numbers are aligned from the left), "TZ" means
 * trailing zeros are kept (numbers aligned from the right).
 */

export interface ExcellonTool {
  number: number;
  diameterMm: number;
  /** Plating, when known (set by mergeExcellon from the source file's plating). */
  plated?: boolean;
  /** Source file label, when merged from several files. */
  source?: string;
}

export interface ExcellonHole {
  tool: number;
  x: number;
  y: number;
}

export interface ExcellonSlot {
  tool: number;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export interface ExcellonFile {
  /** Units declared by the file; output coordinates are always mm. */
  units: "mm" | "in";
  tools: ExcellonTool[];
  holes: ExcellonHole[];
  /** G85 routed slots (milled linearly from start to end by the CAM). */
  slots: ExcellonSlot[];
  /** Plating declared by the file's attributes / name (`TF.FileFunction,Plated|NonPlated`). */
  plating?: "plated" | "non-plated";
  warnings: string[];
}

interface NumberFormat {
  intDigits: number;
  decDigits: number;
  /** true when leading zeros are present (LZ), i.e. trailing zeros may be suppressed. */
  leadingZeros: boolean;
}

export function parseExcellon(text: string): ExcellonFile {
  const warnings: string[] = [];
  const warn = (m: string): void => {
    if (!warnings.includes(m)) warnings.push(m);
  };
  const tools = new Map<number, number>(); // number -> diameter mm
  const holes: ExcellonHole[] = [];
  const slots: ExcellonSlot[] = [];
  let units: "mm" | "in" = "mm";
  let fmt: NumberFormat = { intDigits: 3, decDigits: 3, leadingZeros: false };
  let explicitFormat = false;
  let inHeader = false;
  let current = 0;
  let x = 0;
  let y = 0;
  let incremental = false;
  let routeWarned = false;
  let plating: ExcellonFile["plating"];

  const scale = (): number => (units === "in" ? 25.4 : 1);
  const setUnits = (u: "mm" | "in"): void => {
    units = u;
    if (!explicitFormat)
      fmt = {
        ...fmt,
        ...(u === "in" ? { intDigits: 2, decDigits: 4 } : { intDigits: 3, decDigits: 3 }),
      };
  };

  const num = (raw: string): number => {
    if (raw.includes(".")) return Number(raw) * scale();
    let sign = 1;
    let d = raw;
    if (d.startsWith("-") || d.startsWith("+")) {
      if (d[0] === "-") sign = -1;
      d = d.slice(1);
    }
    if (fmt.leadingZeros) d = d.padEnd(fmt.intDigits + fmt.decDigits, "0");
    return ((sign * Number(d)) / 10 ** fmt.decDigits) * scale();
  };

  const defineTool = (line: string): boolean => {
    const m = /^T0*(\d+)((?:[FSBHZ][-\d.]+)*)C([\d.]+)/.exec(line);
    if (!m) return false;
    tools.set(Number(m[1]), Number(m[3]) * scale());
    return true;
  };

  const lines = text.split(/\r?\n/);
  for (const rawLine of lines) {
    let line = rawLine.trim();
    if (line === "") continue;
    if (line.startsWith(";")) {
      const pf = /FileFunction,(NonPlated|Plated)/i.exec(line);
      if (pf && !plating) plating = /^non/i.test(pf[1]!) ? "non-plated" : "plated";
      const f = /FORMAT=\{(\d):(\d)/.exec(line);
      if (f && !explicitFormat) {
        fmt = { ...fmt, intDigits: Number(f[1]), decDigits: Number(f[2]) };
        explicitFormat = true;
      }
      continue;
    }
    const semi = line.indexOf(";");
    if (semi >= 0) line = line.slice(0, semi).trim();
    line = line.toUpperCase();

    if (line === "M48") {
      inHeader = true;
      continue;
    }
    if (line === "%" || line === "M95") {
      inHeader = false;
      continue;
    }
    const unitLine = /^(METRIC|INCH)(?:,(LZ|TZ))?(?:,(0*)\.(0*))?/.exec(line);
    if (unitLine) {
      setUnits(unitLine[1] === "METRIC" ? "mm" : "in");
      if (unitLine[2]) fmt = { ...fmt, leadingZeros: unitLine[2] === "LZ" };
      if (unitLine[3] !== undefined && unitLine[4] !== undefined) {
        fmt = { ...fmt, intDigits: unitLine[3].length, decDigits: unitLine[4].length };
        explicitFormat = true;
      }
      continue;
    }
    if (line === "M71") {
      setUnits("mm");
      continue;
    }
    if (line === "M72") {
      setUnits("in");
      continue;
    }
    if (/^(FMAT|VER|ICI|DETECT|ATC|BLKD|SBK|SG|TCST|OSTOP|AFS|CCW|R,|\/)/.test(line)) {
      if (line.startsWith("ICI,ON")) warn("ICI incremental coordinates not supported");
      continue;
    }
    if (inHeader) {
      if (line.startsWith("T") && !defineTool(line)) warn(`unparsed tool definition ${line}`);
      continue;
    }
    // Body.
    if (/^T\d/.test(line)) {
      if (line.includes("C")) defineTool(line);
      const m = /^T0*(\d+)/.exec(line);
      current = m ? Number(m[1]) : 0;
      if (current !== 0 && !tools.has(current)) warn(`tool T${current} selected but not defined`);
      continue;
    }
    if (line === "M30" || line === "M00" || line === "M02") break;
    if (/^G0*90$/.test(line)) {
      incremental = false;
      continue;
    }
    if (/^G0*91$/.test(line)) {
      incremental = true;
      continue;
    }
    if (/^(G0*5|G0*81|M0*5|M0*6|M0*9|M47|M70|M80|M90|G93)(?!\d)/.test(line) && !/[XY]/.test(line))
      continue;
    if (/^(G0*[0-3]|M1[5-7])(?!\d)/.test(line)) {
      if (!routeWarned) warn("route mode (G00/G01/M15) is not supported; routed paths ignored");
      routeWarned = true;
      continue;
    }
    if (/^R\d/.test(line)) {
      warn("repeat codes (R) are not supported");
      continue;
    }
    const slot = /^X?([-+\d.]*)Y?([-+\d.]*)G85X?([-+\d.]*)Y?([-+\d.]*)$/.exec(line);
    if (slot && line.includes("G85")) {
      const sx = slot[1] ? num(slot[1]) : x;
      const sy = slot[2] ? num(slot[2]) : y;
      const ex = slot[3] ? num(slot[3]) : sx;
      const ey = slot[4] ? num(slot[4]) : sy;
      slots.push({ tool: current, x1: sx, y1: sy, x2: ex, y2: ey });
      x = ex;
      y = ey;
      continue;
    }
    const coord = /^(?:G0*5)?(?:X([-+\d.]+))?(?:Y([-+\d.]+))?$/.exec(line);
    if (coord && (coord[1] !== undefined || coord[2] !== undefined)) {
      const nx = coord[1] !== undefined ? num(coord[1]) : incremental ? 0 : x;
      const ny = coord[2] !== undefined ? num(coord[2]) : incremental ? 0 : y;
      x = incremental ? x + nx : nx;
      y = incremental ? y + ny : ny;
      if (current === 0) warn("hole without a selected tool ignored");
      else holes.push({ tool: current, x, y });
      continue;
    }
    warn(`unparsed line ${line}`);
  }

  return {
    units,
    tools: [...tools]
      .map(([number, diameterMm]) => ({ number, diameterMm }))
      .sort((a, b) => a.number - b.number),
    holes,
    slots,
    ...(plating ? { plating } : {}),
    warnings,
  };
}

export interface NamedExcellon {
  /** File name or label (used to guess plating when the file does not declare it). */
  name?: string;
  text: string;
}

/** Plating guessed from a drill file name (`…-NPTH.drl` vs `…-PTH.drl`). */
export function platingFromName(name: string | undefined): ExcellonFile["plating"] {
  if (!name) return undefined;
  if (/(^|[^a-z])npth([^a-z]|$)|non[-_ ]?plated/i.test(name)) return "non-plated";
  if (/(^|[^a-z])pth([^a-z]|$)|plated/i.test(name)) return "plated";
  return undefined;
}

/**
 * Merge several drill files (typically PTH + NPTH) into one: tools are renumbered so they stay
 * unique (file 1 keeps its numbers, later files are shifted past the highest number so far) and
 * each tool remembers its plating and source file.
 */
export function mergeExcellon(files: readonly (ExcellonFile & { name?: string })[]): ExcellonFile {
  const out: ExcellonFile = { units: "mm", tools: [], holes: [], slots: [], warnings: [] };
  let base = 0;
  for (const f of files) {
    const map = new Map<number, number>();
    const plated = f.plating ?? platingFromName(f.name);
    for (const t of f.tools) {
      const n = t.number + base;
      map.set(t.number, n);
      out.tools.push({
        number: n,
        diameterMm: t.diameterMm,
        ...(plated ? { plated: plated === "plated" } : {}),
        ...(f.name ? { source: f.name } : {}),
      });
    }
    const re = (n: number) => map.get(n) ?? n + base;
    for (const h of f.holes) out.holes.push({ ...h, tool: re(h.tool) });
    for (const s of f.slots) out.slots.push({ ...s, tool: re(s.tool) });
    for (const w of f.warnings) out.warnings.push(f.name ? `${f.name}: ${w}` : w);
    base = Math.max(base, ...out.tools.map((t) => t.number));
  }
  return out;
}

/** Parse one or more drill files and merge them (see mergeExcellon). */
export function parseExcellonFiles(files: readonly NamedExcellon[]): ExcellonFile {
  const parsed = files.map((f) => ({ ...parseExcellon(f.text), ...(f.name ? { name: f.name } : {}) }));
  if (parsed.length === 1) {
    const only = parsed[0]!;
    const plated = only.plating ?? platingFromName(only.name);
    return {
      ...only,
      tools: only.tools.map((t) => (plated ? { ...t, plated: plated === "plated" } : t)),
    };
  }
  return mergeExcellon(parsed);
}
