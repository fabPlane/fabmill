import { describe, expect, test } from "bun:test";
import { JobSchema } from "@fab-mill/protocol";
import { generatePcbJob, parseGerber, boardOutlineFromGerber } from "../src";

const dir = new URL("../../../examples/a13-2l/", import.meta.url);
const read = (name: string): Promise<string> => Bun.file(new URL(name, dir)).text();

async function realBoard(): Promise<{ copper: string; edge: string; drill: string }> {
  return {
    copper: await read("REVH_MAIN_A13_2L-F_Cu.gtl"),
    edge: await read("REVH_MAIN_A13_2L-Edge_Cuts.gm1"),
    drill: await read("REVH_MAIN_A13_2L.drl"),
  };
}

function xyOf(lines: string[]): { x: number; y: number }[] {
  const out: { x: number; y: number }[] = [];
  let x = 0;
  let y = 0;
  for (const l of lines) {
    if (!/^G[01]\b/.test(l)) continue;
    const mx = /X(-?[\d.]+)/.exec(l);
    const my = /Y(-?[\d.]+)/.exec(l);
    if (mx) x = Number(mx[1]);
    if (my) y = Number(my[1]);
    if (mx || my) out.push({ x, y });
  }
  return out;
}

describe("board outline", () => {
  test("Edge.Cuts chains into one 60 x 32.3 loop", async () => {
    const o = boardOutlineFromGerber(parseGerber(await read("REVH_MAIN_A13_2L-Edge_Cuts.gm1")));
    expect(o.loops).toHaveLength(1);
    expect(o.polygons).toHaveLength(1);
    const xs = o.polygons[0]!.outer.map((p) => p.x);
    const ys = o.polygons[0]!.outer.map((p) => p.y);
    expect(Math.min(...xs)).toBeCloseTo(50);
    expect(Math.max(...xs)).toBeCloseTo(110);
    expect(Math.min(...ys)).toBeCloseTo(-82.3);
    expect(Math.max(...ys)).toBeCloseTo(-50);
  });

  test("outline with an arc corner and an internal cutout", () => {
    const src = `%FSLAX46Y46*%
%MOMM*%
%ADD10C,0.1*%
D10*
X0Y0D02*
X20000000Y0D01*
X20000000Y10000000D01*
X0Y10000000D02*
X0Y0D01*
G75*
X20000000Y10000000D02*
G03*
X15000000Y15000000I-5000000J0D01*
G01*
X0Y15000000D01*
X0Y10000000D01*
X5000000Y5000000D02*
X7000000Y5000000D01*
X7000000Y7000000D01*
X5000000Y7000000D01*
X5000000Y5000000D01*
M02*`;
    const o = boardOutlineFromGerber(parseGerber(src));
    expect(o.openChains).toBe(0);
    expect(o.loops).toHaveLength(2);
    expect(o.polygons).toHaveLength(1);
    expect(o.polygons[0]!.holes).toHaveLength(1);
  });
});

describe("generatePcbJob on the real A13 board", () => {
  test("produces a complete, in-bounds program", async () => {
    const files = await realBoard();
    const t0 = performance.now();
    const r = generatePcbJob(files);
    const ms = performance.now() - t0;
    expect(ms).toBeLessThan(10_000);

    expect(r.board.width).toBeCloseTo(60, 6);
    expect(r.board.height).toBeCloseTo(32.3, 6);
    expect(r.board.sourceOffset.x).toBeCloseTo(50, 6);
    expect(r.board.sourceOffset.y).toBeCloseTo(-82.3, 6);
    expect(r.stats.isolationPaths).toBeGreaterThan(0);
    expect(r.stats.drillHits).toBe(8);
    expect(r.stats.drillTools).toEqual([{ tool: 2, diameter: 0.3, count: 8, slots: 0, change: "atc" }]);
    // The only warning is the DFM finding: three fine-pitch gaps narrower than the 0.2 mm V-bit.
    expect(r.warnings.filter((w) => !w.startsWith("dfm:"))).toEqual([]);
    expect(r.dfm?.violations).toBe(3);
    expect(r.dfm?.minClearance).toBeCloseTo(0.0998, 3);

    const g = r.gcode;
    expect(g[0]).toBe("(fab_mill cam: pcb)");
    expect(g).toContain("(BOARD W60.000 H32.300)");
    expect(g).toContain("$H");
    for (const t of [1, 2, 3]) {
      expect(g).toContain(`M6 T${t}`);
      expect(g).toContain(`G43 H${t}`);
    }
    expect(g.some((l) => l.startsWith("G32 "))).toBe(true);
    expect(g).toContain("G10 L20 P1 Z0");
    expect(g).toContain("M8");
    expect(g).toContain("M9");
    expect(g.at(-1)).toBe("M30");

    // Contract order.
    const idx = (s: string): number => g.findIndex((l) => l.startsWith(s));
    expect(idx("G38.2")).toBeLessThan(idx("G32"));
    expect(idx("G32")).toBeLessThan(idx("M8"));
    expect(idx("M8")).toBeLessThan(idx("M3"));
    expect(idx("M6 T1")).toBeLessThan(idx("M6 T2"));
    expect(idx("M6 T2")).toBeLessThan(idx("M6 T3"));

    // 8 drill plunges in the T2 block.
    const t2 = g.slice(idx("M6 T2"), idx("M6 T3"));
    expect(t2.filter((l) => /^G1 Z-1\.8\b/.test(l))).toHaveLength(8);

    // Everything stays within the board grown by the outline tool radius.
    const rOut = 0.5;
    for (const p of xyOf(g)) {
      expect(p.x).toBeGreaterThanOrEqual(-rOut - 0.01);
      expect(p.x).toBeLessThanOrEqual(60 + rOut + 0.01);
      expect(p.y).toBeGreaterThanOrEqual(-rOut - 0.01);
      expect(p.y).toBeLessThanOrEqual(32.3 + rOut + 0.01);
    }
    // Numbers have at most 4 decimals.
    expect(g.every((l) => !/\d\.\d{5,}/.test(l))).toBe(true);

    // The Job is schema-valid.
    expect(JobSchema.safeParse(r.job).success).toBe(true);
    expect(r.job.operations.map((o) => o.kind)).toEqual([
      "probe",
      "autolevel",
      "mill",
      "drill",
      "mill",
    ]);
  });

  test("options: carvera vacuum, work origin, tabs disabled, single pass", async () => {
    const files = await realBoard();
    const base = generatePcbJob(files);
    const r = generatePcbJob({
      ...files,
      options: {
        dialect: "carvera",
        workOrigin: { x: 12.5, y: 30 },
        isolation: { passes: 1 },
        outline: { tabs: null },
      },
    });
    expect(r.gcode).toContain("M801");
    expect(r.gcode).toContain("M802");
    expect(r.gcode).toContain("G10 L2 P1 X12.5 Y30");
    const withZ = generatePcbJob({ ...files, options: { workOrigin: { x: 1, y: 2, z: -60.5 } } });
    expect(withZ.gcode).toContain("G10 L2 P1 X1 Y2 Z-60.5");
    expect(r.stats.isolationLengthMm).toBeLessThan(base.stats.isolationLengthMm);
    const t3 = r.gcode.slice(r.gcode.indexOf("M6 T3"));
    // Without tabs no Z rise to the tab top (-1.2) happens on the final pass.
    const finalPass = t3.slice(t3.indexOf("G1 Z-1.8 F60"));
    expect(finalPass.some((l) => /Z-1\.2\b/.test(l))).toBe(false);
    const baseT3 = base.gcode.slice(base.gcode.indexOf("M6 T3"));
    const baseFinal = baseT3.slice(baseT3.indexOf("G1 Z-1.8 F60"));
    expect(baseFinal.filter((l) => /^G1 Z-1\.2\b/.test(l))).toHaveLength(4);
  });

  test("without an edge file the copper bounds define the origin and no outline is cut", async () => {
    const files = await realBoard();
    const r = generatePcbJob({ copper: files.copper });
    expect(r.gcode).not.toContain("M6 T3");
    expect(r.board.outline).toEqual([]);
    expect(r.warnings.some((w) => w.includes("no board outline"))).toBe(true);
  });
});
