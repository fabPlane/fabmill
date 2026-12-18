import { describe, expect, test } from "bun:test";
import { checkClearances, generatePcbJob, mergeExcellon, parseExcellon, parseExcellonFiles, planDrills, segSegClosest } from "../src";

/** Excellon text with one hole per listed diameter (mm), laid out along X. */
function drillFile(diams: number[], fn = "Plated,1,2,PTH", slots: Array<[number, number, number, number, number]> = [], y = 2): string {
  const head = ["M48", `; #@! TF.FileFunction,${fn}`, "METRIC", ...diams.map((d, i) => `T${i + 1}C${d.toFixed(3)}`), "%", "G90", "G05"];
  const body: string[] = [];
  diams.forEach((_, i) => {
    body.push(`T${i + 1}`, `X${(2 + i * 2).toFixed(3)}Y${y.toFixed(3)}`);
    for (const s of slots.filter((s) => s[0] === i + 1)) body.push(`X${s[1].toFixed(3)}Y${s[2].toFixed(3)}G85X${s[3].toFixed(3)}Y${s[4].toFixed(3)}`);
  });
  return [...head, ...body, "M30"].join("\n");
}

const PTH = [0.15, 0.2, 0.2, 0.3, 0.432, 0.457, 0.5, 0.6, 1.0, 2.2, 3.75];
const NPTH = [1.15, 1.65];

describe("merged PTH + NPTH and the rack-aware tool plan", () => {
  const merged = parseExcellonFiles([
    { name: "board-PTH.drl", text: drillFile(PTH) },
    { name: "board-NPTH.drl", text: drillFile(NPTH, "NonPlated,1,2,NPTH", [], 6) },
  ]);

  test("mergeExcellon keeps tool numbers unique and records plating", () => {
    expect(merged.tools).toHaveLength(13);
    expect(new Set(merged.tools.map((t) => t.number)).size).toBe(13);
    expect(merged.tools.filter((t) => t.plated === false).map((t) => t.diameterMm)).toEqual([1.15, 1.65]);
    expect(merged.holes).toHaveLength(13);
  });

  test("unlimited rack: one bit per size (equal sizes share), classic numbering T2, T4, T5 …", () => {
    const g = planDrills(merged, 0, 0);
    expect(g).toHaveLength(12);
    expect(g.map((x) => x.tool).slice(0, 4)).toEqual([2, 4, 5, 6]);
    expect(g.every((x) => x.change === "atc")).toBe(true);
  });

  test("10-slot rack: sizes are consolidated so every drill has a rack slot (no tool > 10)", () => {
    const g = planDrills(merged, 0, 0, { x: 0, y: 0 }, { toolSlots: 10 });
    expect(g.length).toBeLessThanOrEqual(8); // 10 slots − T1 isolation − T3 outline
    expect(Math.max(...g.map((x) => x.tool))).toBeLessThanOrEqual(10);
    expect(g.map((x) => x.tool)).not.toContain(1);
    expect(g.map((x) => x.tool)).not.toContain(3);
    expect(g.every((x) => x.change === "atc")).toBe(true);
    for (const x of g) expect(x.oversize).toBeLessThanOrEqual(0.2 + 1e-9);
    expect(g.reduce((n, x) => n + x.holes.length, 0)).toBe(13);
    // NPTH plating survives consolidation per hole.
    const plating = g.flatMap((x) => x.holePlated);
    expect(plating.filter((p) => p === false)).toHaveLength(2);
  });

  test("when consolidation is not allowed, overflow becomes MANUAL tool changes", () => {
    const g = planDrills(merged, 0, 0, { x: 0, y: 0 }, { toolSlots: 10, maxOversize: 0 });
    const manual = g.filter((x) => x.change === "manual");
    expect(manual.length).toBe(12 - 8);
    for (const m of manual) expect(m.tool).toBeGreaterThan(10);
  });
});

const COPPER = `%FSLAX46Y46*%
%MOMM*%
%ADD10C,0.5*%
D10*
X1000000Y1000000D02*
X20000000Y1000000D01*
X1000000Y1650000D02*
X20000000Y1650000D01*
M02*`;
const EDGE = `%FSLAX46Y46*%
%MOMM*%
%ADD11C,0.1*%
D11*
X0Y0D02*
X22000000Y0D01*
X22000000Y10000000D01*
X0Y10000000D01*
X0Y0D01*
M02*`;

describe("PCB job with G85 slots, merged drills and the clearance check", () => {
  const drill = drillFile([0.8, 1.0], "Plated,1,2,PTH", [[2, 5, 5, 8, 5]]);
  const r = generatePcbJob({
    copper: COPPER,
    edge: EDGE,
    drills: [
      { name: "x-PTH.drl", text: drill },
      { name: "x-NPTH.drl", text: drillFile([3.0], "NonPlated,1,2,NPTH", [], 7) },
    ],
    options: { atcSlots: 10 },
  });

  test("G85 slots are milled linearly from start to end, in step-down passes", () => {
    expect(r.stats.slots).toBe(1);
    expect(r.warnings.some((w) => /G85/.test(w))).toBe(false);
    const g = r.gcode;
    const slotMoves = g.filter((l) => /^G1 X8 Y5\b|^G1 X5 Y5\b/.test(l));
    expect(slotMoves.length).toBe(Math.ceil(1.8 / 0.45)); // one lateral move per pass, alternating ends
    const op = r.job.operations.find((o) => o.kind === "mill" && o.purpose === "slot");
    expect(op).toBeDefined();
  });

  test("tool plan reports every tool, its rack slot and the merged NPTH", () => {
    const tp = r.toolPlan;
    expect(tp.atcSlots).toBe(10);
    expect(tp.fitsRack).toBe(true);
    expect(tp.entries.map((e) => e.tool)).toEqual([1, 2, 3, 4, 5]);
    expect(tp.entries.find((e) => e.diameter === 3)?.sources?.[0]?.plated).toBe(false);
    expect(r.gcode.filter((l) => l.startsWith("M6 "))).toHaveLength(5);
  });

  test("two traces 0.15 mm apart are flagged against the 0.2 mm isolation tool", () => {
    const d = r.dfm!;
    expect(d.violations).toBe(1);
    expect(d.minClearance).toBeCloseTo(0.15, 2);
    expect(d.findings[0]!.severity).toBe("error");
    expect(r.warnings.some((w) => w.startsWith("dfm:"))).toBe(true);
    const ok = generatePcbJob({ copper: COPPER, edge: EDGE, options: { isolation: { toolDiameter: 0.1 } } });
    expect(ok.dfm!.violations).toBe(0);
  });
});

describe("clearance helpers", () => {
  test("segment distance", () => {
    expect(segSegClosest({ ax: 0, ay: 0, bx: 1, by: 0 }, { ax: 0.5, ay: 0.3, bx: 2, by: 0.3 }).dist).toBeCloseTo(0.3, 9);
  });
  test("islands farther apart than the search distance are not findings", () => {
    const sq = (x: number) => ({ outer: [{ x, y: 0 }, { x: x + 1, y: 0 }, { x: x + 1, y: 1 }, { x, y: 1 }], holes: [] });
    const r = checkClearances([sq(0), sq(1.5)], { toolDiameter: 0.2 });
    expect(r.findings).toEqual([]);
    expect(r.minClearance).toBeNull();
    const close = checkClearances([sq(0), sq(1.09)], { toolDiameter: 0.2 });
    expect(close.violations).toBe(1);
    expect(close.minClearance).toBeCloseTo(0.09, 6);
  });
  test("plating is read from the file attributes", () => {
    expect(parseExcellon(drillFile([1], "NonPlated,1,2,NPTH")).plating).toBe("non-plated");
    expect(mergeExcellon([{ ...parseExcellon(drillFile([1])), name: "a-NPTH.drl" }]).tools[0]?.plated).toBe(true);
  });
});
