import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { runGcode, splitGcode } from "../src";

const root = join(import.meta.dir, "../../..");

describe("sample PCB job (examples/sample-pcb-job.gcode)", () => {
  test("home, probe, autolevel, isolation T1, drill T2/T4, outline T3 — zero errors, depth held despite warp", async () => {
    const lines = splitGcode(await Bun.file(join(root, "examples/sample-pcb-job.gcode")).text());
    const r = runGcode(lines, { preset: "fabmill-v1" });
    const s = r.summary;
    expect(s.errors).toEqual([]);
    expect(s.alarms).toEqual([]);
    expect(s.warnings).toEqual([]);
    expect(s.ok).toBe(true);
    expect(s.finalState).toBe("Idle");
    expect(s.toolChanges.map((t) => t.to)).toEqual([1, 2, 4, 3]);
    expect(s.probing.grid).toBeGreaterThanOrEqual(12);
    expect(s.autolevel.active).toBe(true);
    const t1 = s.tools.find((t) => t.number === 1)!;
    // Isolation depth target 0.05 mm: held within ±5 µm while the surface under it varies more.
    expect(t1.lateralDepthMm!.min).toBeGreaterThan(0.045);
    expect(t1.lateralDepthMm!.max).toBeLessThan(0.055);
    expect(t1.surfaceUnderCutsMm!.range).toBeGreaterThan(0.01);
    expect(s.tools.reduce((n, t) => n + t.drillHits, 0)).toBe(6);
    expect(s.time.totalS).toBeGreaterThan(60);
    expect(r.realMs).toBeLessThan(5000); // accelerated clock
    expect(r.svg).toContain("<svg");
    expect(r.svg).toContain("T1 ");
  });
});
