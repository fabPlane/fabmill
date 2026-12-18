/**
 * PCB CAM options with defaults. Callers pass a deep-partial object; `resolvePcbCamOptions` fills
 * the rest. Depths are positive distances below the board surface (work Z0); the emitted G-code and
 * Job use negative Z.
 */

export interface TabOptions {
  count: number;
  /** Width of the material bridge left standing, mm. */
  width: number;
  /** Height of the bridge above the bottom of the cut, mm. */
  height: number;
}

/** Machine coordinates of the work origin; Z (board top, approximate) is optional. */
export interface WorkOrigin {
  x: number;
  y: number;
  z?: number;
}

export interface PcbCamOptions {
  /** Job / program name. */
  name: string;
  dialect: "grbl" | "carvera";
  /** Machine coordinates of the work origin; emits G10 L2 P1 when set. */
  workOrigin?: WorkOrigin;
  vacuum: boolean;
  safeZ: number;
  clearanceZ: number;
  boardThickness: number;
  /** Chord tolerance for arcs and offsets, mm. */
  tolerance: number;
  isolation: {
    toolDiameter: number;
    toolKind: "vbit" | "endmill";
    passes: number;
    overlap: number;
    depth: number;
    feed: number;
    plunge: number;
    rpm: number;
  };
  drill: {
    depth: number;
    feed: number;
    rpm: number;
    /** G85 slot milling: lateral feed (mm/min) and depth per pass (mm). */
    slotFeed: number;
    slotStepDown: number;
    /** Largest oversize allowed when consolidating drill sizes for a small ATC rack, mm. */
    maxOversize: number;
  };
  /**
   * Tool plan: the machine's ATC rack size. When set, drill sizes are consolidated to fit and any
   * overflow becomes a manual tool change. Omit for an unlimited rack.
   */
  atcSlots?: number;
  outline: {
    toolDiameter: number;
    stepDown: number;
    depth: number;
    feed: number;
    plunge: number;
    rpm: number;
    tabs: TabOptions | null;
  };
  probe: {
    /** Work Z target of the G38.2 surface probe. */
    z: number;
    feed: number;
  };
  autolevel: {
    enabled: boolean;
    /** Target grid spacing, mm. */
    spacing: number;
    /** Inset from the board edge, mm. */
    inset: number;
    feed: number;
  };
}

/** Deep-partial input shape accepted by generatePcbJob (`outline.tabs: null` disables tabs). */
export interface PcbCamOptionsInput {
  name?: string;
  dialect?: PcbCamOptions["dialect"];
  workOrigin?: WorkOrigin;
  vacuum?: boolean;
  safeZ?: number;
  clearanceZ?: number;
  boardThickness?: number;
  tolerance?: number;
  isolation?: Partial<PcbCamOptions["isolation"]>;
  drill?: Partial<PcbCamOptions["drill"]>;
  atcSlots?: number;
  outline?: Partial<Omit<PcbCamOptions["outline"], "tabs">> & { tabs?: Partial<TabOptions> | null };
  probe?: Partial<PcbCamOptions["probe"]>;
  autolevel?: Partial<PcbCamOptions["autolevel"]>;
}

export const DEFAULT_PCB_CAM_OPTIONS: PcbCamOptions = {
  name: "pcb",
  dialect: "grbl",
  vacuum: true,
  safeZ: 2,
  clearanceZ: 10,
  boardThickness: 1.6,
  tolerance: 0.01,
  isolation: {
    toolDiameter: 0.2,
    toolKind: "vbit",
    passes: 2,
    overlap: 0.4,
    depth: 0.05,
    feed: 300,
    plunge: 60,
    rpm: 24000,
  },
  drill: { depth: 1.8, feed: 100, rpm: 20000, slotFeed: 60, slotStepDown: 0.45, maxOversize: 0.2 },
  outline: {
    toolDiameter: 1.0,
    stepDown: 0.6,
    depth: 1.8,
    feed: 250,
    plunge: 60,
    rpm: 24000,
    tabs: { count: 4, width: 2, height: 0.6 },
  },
  probe: { z: -5, feed: 60 },
  autolevel: { enabled: true, spacing: 10, inset: 1, feed: 60 },
};

export function resolvePcbCamOptions(input: PcbCamOptionsInput = {}): PcbCamOptions {
  const d = DEFAULT_PCB_CAM_OPTIONS;
  const outlineIn = input.outline ?? {};
  const { tabs: tabsIn, ...outlineRest } = outlineIn;
  const tabs: TabOptions | null =
    tabsIn === null ? null : { count: 4, width: 2, height: 0.6, ...d.outline.tabs, ...tabsIn };
  const out: PcbCamOptions = {
    name: input.name ?? d.name,
    dialect: input.dialect ?? d.dialect,
    vacuum: input.vacuum ?? d.vacuum,
    safeZ: input.safeZ ?? d.safeZ,
    clearanceZ: input.clearanceZ ?? d.clearanceZ,
    boardThickness: input.boardThickness ?? d.boardThickness,
    tolerance: input.tolerance ?? d.tolerance,
    isolation: { ...d.isolation, ...input.isolation },
    drill: { ...d.drill, ...input.drill },
    outline: { ...d.outline, ...outlineRest, tabs },
    probe: { ...d.probe, ...input.probe },
    autolevel: { ...d.autolevel, ...input.autolevel },
  };
  if (input.workOrigin) out.workOrigin = { ...input.workOrigin };
  if (input.atcSlots !== undefined) out.atcSlots = input.atcSlots;
  return out;
}
