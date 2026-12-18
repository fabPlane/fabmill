import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generatePcbJob } from "@fab-mill/cam";
import { getPreset, runGcode } from "@fab-mill/simulator";
import { pcbCommand } from "../src/pcb";

const root = join(import.meta.dir, "../../..");
const ex = (f: string) => join(root, "examples/a13-2l", f);
const tmp = mkdtempSync(join(tmpdir(), "fab-mill-pcb-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe("CORE: real EDA board (A13 2L) → cam → G-code → simulator", () => {
  test("runs with zero errors, sane bounds and held isolation depth", async () => {
    const preset = getPreset("fabmill-v1");
    const cam = generatePcbJob({
      copper: await Bun.file(ex("REVH_MAIN_A13_2L-F_Cu.gtl")).text(),
      edge: await Bun.file(ex("REVH_MAIN_A13_2L-Edge_Cuts.gm1")).text(),
      drill: await Bun.file(ex("REVH_MAIN_A13_2L.drl")).text(),
      options: { workOrigin: { x: preset.workOrigin.x, y: preset.workOrigin.y, z: preset.bedZ + preset.stock.thickness } },
    });
    expect(cam.board.width).toBeCloseTo(60, 3);
    expect(cam.board.height).toBeCloseTo(32.3, 3);
    expect(cam.stats.isolationPaths).toBeGreaterThan(50);
    expect(cam.stats.drillHits).toBe(8);
    const r = runGcode(cam.gcode, { preset });
    const s = r.summary;
    expect(s.errors).toEqual([]);
    expect(s.alarms).toEqual([]);
    expect(s.warnings).toEqual([]);
    expect(s.finalState).toBe("Idle");
    expect(s.lines.processed).toBe(cam.gcode.length);
    // bounds: inside the board (and well inside ~110 × 82.3 mm) plus the outline tool radius
    const rad = 0.5;
    const b = s.bounds.cutsWork!;
    expect(b.minX).toBeGreaterThanOrEqual(-rad - 0.01);
    expect(b.minY).toBeGreaterThanOrEqual(-rad - 0.01);
    expect(b.maxX).toBeLessThanOrEqual(60 + rad + 0.01);
    expect(b.maxY).toBeLessThanOrEqual(32.3 + rad + 0.01);
    expect(b.maxX - b.minX).toBeLessThanOrEqual(110 + 2 * rad);
    // ATC: T1 isolation, T2 drill, T3 outline
    expect(s.toolChanges.map((t) => t.to)).toEqual([1, 2, 3]);
    expect(s.tools.find((t) => t.number === 2)!.drillHits).toBe(8);
    // autolevel held isolation depth (0.05 mm) despite the warped board
    const t1 = s.tools.find((t) => t.number === 1)!;
    expect(t1.lateralDepthMm!.min).toBeGreaterThan(0.045);
    expect(t1.lateralDepthMm!.max).toBeLessThan(0.055);
    expect(t1.surfaceUnderCutsMm!.range).toBeGreaterThan(0.01);
    expect(s.autolevel.active).toBe(true);
    expect(s.probing.grid).toBe(cam.stats.autolevel!.nx * cam.stats.autolevel!.ny);
  });

  test("the documented `pcb` command writes job.gcode, trace.svg and summary.json", async () => {
    const out = join(tmp, "a13");
    const log: string[] = [];
    const orig = console.log;
    console.log = (...a: unknown[]) => void log.push(a.join(" "));
    let code: number;
    try {
      code = await pcbCommand({
        copper: ex("REVH_MAIN_A13_2L-F_Cu.gtl"),
        edge: ex("REVH_MAIN_A13_2L-Edge_Cuts.gm1"),
        drill: ex("REVH_MAIN_A13_2L.drl"),
        preset: "fabmill-v1",
        out,
      });
    } finally {
      console.log = orig;
    }
    expect(code).toBe(0);
    const text = log.join("\n");
    expect(text).toContain("60.00 × 32.30 mm");
    expect(text).toContain("errors       0");
    const svg = await Bun.file(join(out, "trace.svg")).text();
    expect(svg.startsWith("<svg")).toBe(true);
    expect(svg).toContain("autolevel probe");
    const summary = JSON.parse(await Bun.file(join(out, "summary.json")).text());
    expect(summary.checks.cutsInsideBoardPlusToolRadius).toBe(true);
    expect(summary.simulation.ok).toBe(true);
    expect((await Bun.file(join(out, "job.gcode")).text()).split("\n").length).toBeGreaterThan(1000);
  });
});
