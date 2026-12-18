/**
 * The whole PCB pipeline: copper Gerber + optional Edge.Cuts + optional Excellon in, a neutral Job
 * plus a ready-to-run G-code program out. Work coordinates put the board's lower-left corner at
 * (0, 0); everything returned (board, copper, toolpaths) is in work coordinates.
 */
import type { Job, Operation, Path, Point2, Tool } from "@fab-mill/protocol";
import { boardOutlineFromGerber } from "./board-outline";
import { checkClearances, type ClearanceReport } from "./dfm";
import { planDrills, type DrillGroup, type DrillSource } from "./drill-plan";
import { parseExcellonFiles, type NamedExcellon } from "./excellon";
import {
  autolevelGrid,
  emitDrills,
  emitOutline,
  emitPaths,
  emitPreamble,
  emitProbe,
  emitSlots,
  emitToolBlockStart,
  vacuumOff,
  vacuumOn,
  type AutolevelGrid,
} from "./gcode-emit";
import { GcodeProgram } from "./gcode-program";
import {
  boundsOf,
  offsetPolygons,
  polygonsBounds,
  translatePolygons,
  type Bounds,
  type Polygon,
} from "./geometry";
import { parseGerber } from "./gerber-parser";
import { gerberToPolygons } from "./gerber-render";
import {
  resolvePcbCamOptions,
  type PcbCamOptions,
  type PcbCamOptionsInput,
  type WorkOrigin,
} from "./options";
import { cutoutToolpaths, isolationToolpaths, pathsLength } from "./toolpaths";

export interface PcbCamInput {
  /** Copper layer Gerber file contents. */
  copper: string;
  /** Edge.Cuts / profile Gerber file contents. */
  edge?: string;
  /** Excellon drill file contents; several files (PTH + NPTH) are merged. */
  drill?: string | readonly string[];
  /** Named drill files (the name helps detect PTH / NPTH); merged with `drill`. */
  drills?: readonly NamedExcellon[];
  options?: PcbCamOptionsInput;
  /** Run the copper clearance / DFM check (default true). */
  dfm?: boolean;
  /**
   * Choose the work origin once the board size is known (e.g. to place the board on the
   * machine's stock). Overrides `options.workOrigin`.
   */
  placeWorkOrigin?: (board: { width: number; height: number }) => WorkOrigin;
}

export interface ToolPlanEntry {
  tool: number;
  kind: Tool["kind"];
  diameter: number;
  name: string;
  purpose: "isolation" | "drill" | "outline";
  change: "atc" | "manual";
  holes: number;
  slots: number;
  /** Source drill sizes (drill entries; more than one when consolidated). */
  sources?: DrillSource[];
  /** Largest oversize of a consolidated drill, mm. */
  oversize?: number;
}

export interface ToolPlan {
  /** ATC rack size the plan was made for (null = unlimited). */
  atcSlots: number | null;
  entries: ToolPlanEntry[];
  atcTools: number;
  manualTools: number;
  /** Tool changes (M6) in the program. */
  toolChanges: number;
  /** Distinct drill sizes in the input before consolidation. */
  drillSizes: number;
  /** Human-readable consolidation notes ("0.432 + 0.457 + 0.5 → T6 ⌀0.5"). */
  consolidations: string[];
  /** Every tool fits the rack (no manual changes needed). */
  fitsRack: boolean;
}

export interface BoardInfo {
  width: number;
  height: number;
  /** Work-coordinate bounds (minX = minY = 0). */
  bounds: Bounds;
  /** Board area with cutouts, work coordinates. Empty when no edge file was given. */
  outline: Polygon[];
  /** What was subtracted from source (Gerber/Excellon) coordinates. */
  sourceOffset: Point2;
}

export interface PcbCamStats {
  copperPolygons: number;
  isolationPaths: number;
  isolationLengthMm: number;
  drillHits: number;
  /** G85 routed slots milled. */
  slots: number;
  drillTools: { tool: number; diameter: number; count: number; slots: number; change: "atc" | "manual" }[];
  outlineLengthMm: number;
  autolevel: { nx: number; ny: number; spacingX: number; spacingY: number };
  tools: Tool[];
}

export interface PcbCamResult {
  job: Job;
  gcode: string[];
  board: BoardInfo;
  /** Copper polygons in work coordinates. */
  copper: Polygon[];
  stats: PcbCamStats;
  toolPlan: ToolPlan;
  /** Drill / slot groups in program order (work coordinates). */
  drillGroups: DrillGroup[];
  /** Copper clearance check against the isolation tool (null when disabled). */
  dfm: ClearanceReport | null;
  warnings: string[];
  /** Resolved options actually used. */
  options: PcbCamOptions;
}

export function generatePcbJob(input: PcbCamInput): PcbCamResult {
  const o = resolvePcbCamOptions(input.options);
  const warnings: string[] = [];

  const copperLayer = parseGerber(input.copper);
  warnings.push(...copperLayer.warnings.map((w) => `copper: ${w}`));
  const copperSrc = gerberToPolygons(copperLayer, { tolerance: o.tolerance });

  let boardSrc: Polygon[] = [];
  if (input.edge !== undefined) {
    const edgeLayer = parseGerber(input.edge);
    warnings.push(...edgeLayer.warnings.map((w) => `edge: ${w}`));
    const outline = boardOutlineFromGerber(edgeLayer, { tolerance: o.tolerance });
    warnings.push(...outline.warnings.map((w) => `edge: ${w}`));
    boardSrc = outline.polygons;
  }
  const drillFiles: NamedExcellon[] = [
    ...(input.drill === undefined ? [] : typeof input.drill === "string" ? [input.drill] : input.drill).map(
      (text) => ({ text }),
    ),
    ...(input.drills ?? []),
  ];
  const drill = drillFiles.length > 0 ? parseExcellonFiles(drillFiles) : null;
  if (drill) warnings.push(...drill.warnings.map((w) => `drill: ${w}`));

  const srcBounds = polygonsBounds(boardSrc) ??
    polygonsBounds(copperSrc) ??
    boundsOf(drill?.holes ?? []) ?? { minX: 0, minY: 0, maxX: 0, maxY: 0 };
  if (boardSrc.length === 0)
    warnings.push("no board outline: using copper bounds, outline cut skipped");
  const off = { x: srcBounds.minX, y: srcBounds.minY };
  const width = srcBounds.maxX - srcBounds.minX;
  const height = srcBounds.maxY - srcBounds.minY;
  if (input.placeWorkOrigin) o.workOrigin = { ...input.placeWorkOrigin({ width, height }) };
  const board = translatePolygons(boardSrc, -off.x, -off.y);
  const copper = translatePolygons(copperSrc, -off.x, -off.y);

  // Isolation, clipped to the board grown by the tool radius.
  const iso = o.isolation;
  const clip =
    board.length > 0 ? offsetPolygons(board, iso.toolDiameter / 2, o.tolerance) : undefined;
  const isolation = isolationToolpaths(
    copper,
    {
      toolDiameter: iso.toolDiameter,
      passes: iso.passes,
      overlap: iso.overlap,
      tolerance: o.tolerance,
    },
    clip,
  );
  const lastIso = lastPoint(isolation.paths) ?? { x: 0, y: 0 };

  const drills: DrillGroup[] = drill
    ? planDrills(drill, off.x, off.y, lastIso, {
        ...(o.atcSlots !== undefined ? { toolSlots: o.atcSlots } : {}),
        maxOversize: o.drill.maxOversize,
      })
    : [];
  const outside = drills
    .flatMap((g) => [...g.holes, ...g.slots.flatMap((sl) => [sl.a, sl.b])])
    .filter((h) => h.x < -1e-6 || h.y < -1e-6 || h.x > width + 1e-6 || h.y > height + 1e-6);
  if (outside.length > 0)
    warnings.push(`${outside.length} drill hole(s) lie outside the board bounds`);
  const lastGroup = drills[drills.length - 1];
  const lastDrill = lastGroup?.slots.at(-1)?.b ?? lastGroup?.holes.at(-1) ?? lastIso;

  const cutout =
    board.length > 0
      ? cutoutToolpaths(board, o.outline.toolDiameter, o.tolerance, lastDrill)
      : null;

  const grid =
    o.autolevel.enabled && width > 0 && height > 0
      ? autolevelGrid(width, height, o.autolevel.spacing, o.autolevel.inset)
      : null;
  const probeAt = { x: width / 2, y: height / 2 };

  const tools = buildTools(o, drills, cutout !== null);
  const operations = buildOperations(
    o,
    probeAt,
    grid,
    isolation.paths,
    drills,
    cutout?.paths ?? null,
  );
  const job: Job = {
    name: o.name,
    units: "mm",
    safeZ: o.safeZ,
    clearanceZ: o.clearanceZ,
    tools,
    material: { name: "FR4", thicknessMm: o.boardThickness, copperUm: 35 },
    operations,
  };

  const gcode = renderPcbGcode(
    o,
    tools,
    { width, height },
    probeAt,
    grid,
    isolation.paths,
    drills,
    cutout?.paths ?? null,
  );

  const drillHits = drills.reduce((n, g) => n + g.holes.length, 0);
  const slotCount = drills.reduce((n, g) => n + g.slots.length, 0);
  const toolPlan = buildToolPlan(o, tools, drills);
  if (toolPlan.consolidations.length > 0)
    warnings.push(
      `tool plan: ${toolPlan.drillSizes} drill sizes consolidated to ${drills.length} bits for the ${o.atcSlots}-slot rack (${toolPlan.consolidations.join("; ")})`,
    );
  if (toolPlan.manualTools > 0)
    warnings.push(
      `tool plan: ${toolPlan.manualTools} tool(s) do not fit the ${o.atcSlots}-slot rack and need a manual tool change (${toolPlan.entries
        .filter((e) => e.change === "manual")
        .map((e) => `T${e.tool} ⌀${e.diameter}`)
        .join(", ")})`,
    );
  const dfm =
    input.dfm === false
      ? null
      : checkClearances(copper, { toolDiameter: iso.toolDiameter, ...(board.length ? { board } : {}) });
  if (dfm && dfm.violations > 0)
    warnings.push(
      `dfm: ${dfm.violations} copper gap(s) narrower than the ⌀${iso.toolDiameter} mm isolation tool (min ${dfm.minClearance?.toFixed(3)} mm) will not be isolated`,
    );
  return {
    job,
    gcode,
    board: {
      width,
      height,
      bounds: { minX: 0, minY: 0, maxX: width, maxY: height },
      outline: board,
      sourceOffset: off,
    },
    copper,
    stats: {
      copperPolygons: copper.length,
      isolationPaths: isolation.paths.length,
      isolationLengthMm: isolation.lengthMm,
      drillHits,
      slots: slotCount,
      drillTools: drills.map((g) => ({
        tool: g.tool,
        diameter: g.diameter,
        count: g.holes.length,
        slots: g.slots.length,
        change: g.change,
      })),
      outlineLengthMm: cutout ? pathsLength(cutout.paths) : 0,
      autolevel: grid
        ? { nx: grid.nx, ny: grid.ny, spacingX: grid.spacingX, spacingY: grid.spacingY }
        : { nx: 0, ny: 0, spacingX: 0, spacingY: 0 },
      tools,
    },
    toolPlan,
    drillGroups: drills,
    dfm,
    warnings,
    options: o,
  };
}

function buildToolPlan(
  o: PcbCamOptions,
  tools: readonly Tool[],
  drills: readonly DrillGroup[],
): ToolPlan {
  const byTool = new Map(drills.map((g) => [g.tool, g]));
  const entries: ToolPlanEntry[] = tools.map((t) => {
    const g = byTool.get(t.number);
    return {
      tool: t.number,
      kind: t.kind,
      diameter: t.diameter,
      name: t.name ?? `T${t.number}`,
      purpose: g ? "drill" : t.number === 1 ? "isolation" : "outline",
      change: t.change ?? "atc",
      holes: g?.holes.length ?? 0,
      slots: g?.slots.length ?? 0,
      ...(g ? { sources: g.sources, oversize: g.oversize } : {}),
    };
  });
  const sizes = new Set(drills.flatMap((g) => g.sources.map((s) => s.diameter.toFixed(3))));
  const consolidations = drills
    .filter((g) => new Set(g.sources.map((s) => s.diameter.toFixed(3))).size > 1)
    .map(
      (g) =>
        `${[...new Set(g.sources.map((s) => Number(s.diameter.toFixed(4))))].join(" + ")} → T${g.tool} ⌀${Number(g.diameter.toFixed(4))}`,
    );
  const manualTools = entries.filter((e) => e.change === "manual").length;
  return {
    atcSlots: o.atcSlots ?? null,
    entries,
    atcTools: entries.length - manualTools,
    manualTools,
    toolChanges: entries.length,
    drillSizes: sizes.size,
    consolidations,
    fitsRack: manualTools === 0,
  };
}

function lastPoint(paths: readonly Path[]): Point2 | undefined {
  const p = paths[paths.length - 1];
  if (!p) return undefined;
  return p.closed ? p.points[0] : p.points[p.points.length - 1];
}

function buildTools(o: PcbCamOptions, drills: readonly DrillGroup[], outline: boolean): Tool[] {
  const iso = o.isolation;
  const tools: Tool[] = [
    {
      number: 1,
      kind: iso.toolKind,
      diameter: iso.toolDiameter,
      name: `isolation ${iso.toolKind === "vbit" ? "V-bit" : "end mill"} ${iso.toolDiameter}mm`,
      rpm: iso.rpm,
      feedMmMin: iso.feed,
      plungeMmMin: iso.plunge,
    },
  ];
  for (const g of drills) {
    tools.push({
      number: g.tool,
      kind: "drill",
      diameter: g.diameter,
      name: `drill ${Number(g.diameter.toFixed(4))}mm`,
      rpm: o.drill.rpm,
      plungeMmMin: o.drill.feed,
      ...(g.slots.length > 0 ? { feedMmMin: o.drill.slotFeed } : {}),
      ...(g.change === "manual" ? { change: "manual" as const } : {}),
    });
  }
  if (outline) {
    tools.push({
      number: 3,
      kind: "endmill",
      diameter: o.outline.toolDiameter,
      name: `outline end mill ${o.outline.toolDiameter}mm`,
      rpm: o.outline.rpm,
      feedMmMin: o.outline.feed,
      plungeMmMin: o.outline.plunge,
    });
  }
  return tools.sort((a, b) => a.number - b.number);
}

function buildOperations(
  o: PcbCamOptions,
  probeAt: Point2,
  grid: AutolevelGrid | null,
  isolation: Path[],
  drills: readonly DrillGroup[],
  outline: Path[] | null,
): Operation[] {
  const ops: Operation[] = [{ kind: "probe", at: probeAt, setZeroAt: 0 }];
  if (grid && grid.width > 0 && grid.height > 0) {
    ops.push({
      kind: "autolevel",
      origin: { x: grid.x0, y: grid.y0 },
      width: grid.width,
      height: grid.height,
      nx: grid.nx,
      ny: grid.ny,
    });
  }
  ops.push({
    kind: "mill",
    tool: 1,
    purpose: "isolation",
    depth: -o.isolation.depth,
    paths: isolation,
  });
  for (const g of drills) {
    if (g.holes.length > 0)
      ops.push({ kind: "drill", tool: g.tool, depth: -o.drill.depth, holes: g.holes });
    if (g.slots.length > 0)
      ops.push({
        kind: "mill",
        tool: g.tool,
        purpose: "slot",
        depth: -o.drill.depth,
        stepDown: o.drill.slotStepDown,
        paths: g.slots.map((sl) => ({ points: [sl.a, sl.b], closed: false })),
      });
  }
  if (outline) {
    ops.push({
      kind: "mill",
      tool: 3,
      purpose: "outline",
      depth: -o.outline.depth,
      stepDown: o.outline.stepDown,
      paths: outline,
      ...(o.outline.tabs ? { tabs: { ...o.outline.tabs } } : {}),
    });
  }
  return ops;
}

function renderPcbGcode(
  o: PcbCamOptions,
  tools: readonly Tool[],
  board: { width: number; height: number },
  probeAt: Point2,
  grid: AutolevelGrid | null,
  isolation: readonly Path[],
  drills: readonly DrillGroup[],
  outline: readonly Path[] | null,
): string[] {
  const prog = new GcodeProgram();
  emitPreamble(prog, o, tools, board);
  emitProbe(prog, o, 1, probeAt, grid);
  const vOn = vacuumOn(o);
  if (vOn) prog.raw(vOn);
  prog.spindleOn(o.isolation.rpm);
  emitPaths(prog, isolation, o.isolation.depth, o.isolation.feed, o.isolation.plunge, o.safeZ);
  prog.spindleOff();
  for (const g of drills) {
    const manual =
      g.change === "manual" ? `insert T${g.tool} drill ${Number(g.diameter.toFixed(4))}mm` : undefined;
    emitToolBlockStart(prog, o, g.tool, o.drill.rpm, manual);
    emitDrills(prog, g.holes, o.drill.depth, o.drill.feed, o.safeZ);
    emitSlots(prog, g.slots, o.drill.depth, o.drill.slotStepDown, o.drill.slotFeed, o.drill.feed, o.safeZ);
    prog.spindleOff();
  }
  if (outline) {
    emitToolBlockStart(prog, o, 3, o.outline.rpm);
    emitOutline(prog, o, outline);
    prog.spindleOff();
  }
  const vOff = vacuumOff(o);
  if (vOff) prog.raw(vOff);
  prog.rapid({ z: o.clearanceZ });
  prog.raw("M30");
  return prog.toLines();
}
