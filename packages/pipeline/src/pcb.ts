/**
 * The PCB pipeline shared by `fab-mill pcb` and the web app: Gerber copper + Edge.Cuts + any
 * number of Excellon files (PTH, NPTH) → CAM with a rack-aware tool plan and a DFM clearance
 * check → board placed on the preset's virtual stock → stateful simulation (warped board, probing,
 * G32 autolevel, ATC, manual tool changes) → summary.
 */
import {
  generatePcbJob,
  type NamedExcellon,
  type PcbCamOptionsInput,
  type PcbCamResult,
} from "@fab-mill/cam";
import {
  getPreset,
  placeBoardOnStock,
  runGcode,
  type JobSummary,
  type Preset,
  type RunResult,
  type StockPlacement,
} from "@fab-mill/simulator";

export interface PcbPipelineInput {
  copper: string;
  edge?: string;
  drills?: readonly NamedExcellon[];
  /** Simulator preset id (default fabmill-v1). */
  preset?: string;
  name?: string;
  /** CAM option overrides (isolation, drill, outline, autolevel, ...). */
  cam?: PcbCamOptionsInput;
  /** Margin between the board and the stock edges, mm (default 5). */
  stockMargin?: number;
  /** SVG title/subtitle override; the SVG is always rendered. */
  title?: string;
  source?: string;
}

export interface PcbPipelineResult {
  name: string;
  preset: Preset;
  placement: StockPlacement;
  cam: PcbCamResult;
  sim: RunResult;
  camMs: number;
  checks: { cutsInsideBoardPlusToolRadius: boolean; outlineToolRadius: number };
  /** Everything worth writing to summary.json (plain JSON). */
  summary: PcbPipelineSummary;
}

export interface PcbPipelineSummary {
  board: {
    name: string;
    widthMm: number;
    heightMm: number;
    boundsWork: PcbCamResult["board"]["bounds"];
    sourceOffset: PcbCamResult["board"]["sourceOffset"];
  };
  placement: {
    workOrigin: StockPlacement["workOrigin"];
    stock: { origin: { x: number; y: number }; width: number; height: number; warpMm: number };
    resized: boolean;
    fits: boolean;
    notes: string[];
  };
  cam: PcbCamResult["stats"] & { warnings: string[]; gcodeLines: number; runtimeMs: number };
  toolPlan: PcbCamResult["toolPlan"];
  dfm: PcbCamResult["dfm"];
  checks: { cutsInsideBoardPlusToolRadius: boolean };
  simulation: JobSummary;
}

export function defaultJobName(copperFile: string | undefined): string {
  if (!copperFile) return "pcb";
  const base = copperFile.split(/[\\/]/).pop() ?? copperFile;
  return base.replace(/[-_.]?F[_.]Cu.*$/i, "").replace(/\.[^.]+$/, "") || "pcb";
}

export function runPcbPipeline(input: PcbPipelineInput): PcbPipelineResult {
  const presetId = input.preset ?? "fabmill-v1";
  const base = getPreset(presetId);
  const name = input.name ?? "pcb";
  let placement: StockPlacement | null = null;
  const camIn = input.cam ?? {};
  const options: PcbCamOptionsInput = {
    name,
    dialect: presetId.startsWith("carvera") ? "carvera" : "grbl",
    ...(base.atc.enabled ? { atcSlots: base.atc.slots.length } : {}),
    ...camIn,
  };
  const t0 = performance.now();
  const cam = generatePcbJob({
    copper: input.copper,
    ...(input.edge !== undefined ? { edge: input.edge } : {}),
    ...(input.drills && input.drills.length ? { drills: input.drills } : {}),
    options,
    placeWorkOrigin: (board) => {
      placement = placeBoardOnStock(base, board, {
        ...(input.stockMargin !== undefined ? { margin: input.stockMargin } : {}),
      });
      return placement.workOrigin;
    },
  });
  const camMs = performance.now() - t0;
  const placed: StockPlacement = placement ?? placeBoardOnStock(base, { width: cam.board.width, height: cam.board.height });
  const preset = placed.preset;
  const b = cam.board;
  const iso = cam.options.isolation;
  const sim = runGcode(cam.gcode, {
    preset,
    ...(input.source ? { source: input.source } : {}),
    svg: {
      title: input.title ?? `${name} — simulated on ${preset.name.split(" (")[0]}`,
      subtitle: `${b.width.toFixed(1)} × ${b.height.toFixed(1)} mm board · ${cam.stats.isolationPaths} isolation paths (⌀${iso.toolDiameter} mm, ${iso.passes} passes, ${iso.depth} mm deep) · ${cam.stats.drillHits} drill hits · ${cam.stats.slots} slots · cutout with ${cam.options.outline.tabs?.count ?? 0} tabs · ${cam.stats.autolevel.nx ? `${cam.stats.autolevel.nx}×${cam.stats.autolevel.ny} autolevel grid` : "no autolevel"}`,
      copper: cam.copper,
      outline: b.outline,
    },
  });
  const r = (cam.options.outline.toolDiameter ?? 1) / 2;
  const cb = sim.summary.bounds.cutsWork;
  const inside =
    !!cb &&
    cb.minX >= -r - 0.01 &&
    cb.minY >= -r - 0.01 &&
    cb.maxX <= b.width + r + 0.01 &&
    cb.maxY <= b.height + r + 0.01;
  const summary: PcbPipelineSummary = {
    board: { name, widthMm: b.width, heightMm: b.height, boundsWork: b.bounds, sourceOffset: b.sourceOffset },
    placement: {
      workOrigin: placed.workOrigin,
      stock: {
        origin: { ...placed.stock.origin },
        width: placed.stock.width,
        height: placed.stock.height,
        warpMm: placed.stock.warp,
      },
      resized: placed.resized,
      fits: placed.fits,
      notes: placed.notes,
    },
    cam: { ...cam.stats, warnings: cam.warnings, gcodeLines: cam.gcode.length, runtimeMs: Math.round(camMs) },
    toolPlan: cam.toolPlan,
    dfm: cam.dfm,
    checks: { cutsInsideBoardPlusToolRadius: inside },
    simulation: sim.summary,
  };
  return {
    name,
    preset,
    placement: placed,
    cam,
    sim,
    camMs,
    checks: { cutsInsideBoardPlusToolRadius: inside, outlineToolRadius: r },
    summary,
  };
}
