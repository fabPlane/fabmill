import { describe, expect, test } from "bun:test";
import { failures, machine, PREAMBLE, run } from "./helpers";

describe("ATC and tool length offsets", () => {
  test("M6 drops, picks, calibrates on the tool setter and applies the TLO", () => {
    const m = machine();
    expect(failures(run(m, [...PREAMBLE, "M6 T1", "M6 T3"]))).toEqual([]);
    expect(m.currentTool).toBe(3);
    // measured TLO equals the tool's true length offset (within probe resolution)
    expect(m.toolTable.get(1)).toBeCloseTo(1.234, 4);
    expect(m.toolTable.get(3)).toBeCloseTo(0.652, 4);
    expect(m.tlo).toBeCloseTo(0.652, 4);
    expect(m.recorder.toolChanges.map((t) => [t.from, t.to])).toEqual([[0, 1], [1, 3]]);
    expect(m.recorder.probes.filter((p) => p.kind === "setter").length).toBe(2);
    expect(m.recorder.time.toolchange).toBeGreaterThan(5000);
    // collet went through unclamp/clamp and ended clamped
    expect(m.snapshot().colletClamped).toBe(true);
  });
  test("G43 H / G49 / G43.1 tool offsets", () => {
    const m = machine();
    run(m, ["M6 T1", "M6 T2", "G43 H1"]);
    expect(m.tlo).toBeCloseTo(1.234, 4);
    run(m, ["G49"]);
    expect(m.tlo).toBe(0);
    run(m, ["G43.1 Z2.5"]);
    expect(m.tlo).toBe(2.5);
    expect(run(m, ["G43 H9"])[0]!.code).toBe(37);
  });
  test("unknown tool → ATC alarm; manual collet and M493.2", () => {
    const m = machine();
    expect(run(m, ["M6 T42"])[0]!.code).toBe(9);
    expect(m.alarm?.code).toBe(70);
    run(m, ["$X", "M490.2"]);
    expect(m.snapshot().colletClamped).toBe(false);
    expect(run(m, ["M3 S1000"])[0]!.ok).toBe(false);
    run(m, ["M490.1", "M493.2 T2"]);
    expect(m.currentTool).toBe(2);
  });
  test("cutting with the same tool length difference stays at the commanded depth", () => {
    const m = machine();
    const rs = run(m, [...PREAMBLE, "M6 T1", "G0 X10 Y10 Z2", "G38.2 Z-5 F60", "G10 L20 P1 Z0", "G0 Z2", "M6 T3", "G0 X10 Y10 Z2", "M3 S20000", "G1 Z-0.2 F60", "G0 Z2"]);
    expect(failures(rs)).toEqual([]);
    expect(m.recorder.depthFor(3).plunge.max).toBeCloseTo(0.2, 3); // different tool, same depth
  });
});

describe("probing and autolevel", () => {
  test("G38.2 finds the warped copper surface", () => {
    const m = machine();
    run(m, [...PREAMBLE, "M6 T1", "G0 X10 Y10 Z3", "G38.2 Z-5 F60"]);
    const pr = m.probeResult!;
    expect(pr.hit).toBe(true);
    const tip = m.toolTip(m.actual(pr.pos));
    expect(tip).toBeCloseTo(m.world.surfaceAt(pr.pos.x, pr.pos.y).z, 4);
    expect(m.recorder.probes.at(-1)!.kind).toBe("surface");
  });
  test("G38.2 without contact → ALARM:5; G38.3 does not alarm; G38.4 probes away", () => {
    const m = machine();
    expect(run(m, ["G38.2 Z-5 F100"])[0]!.code).toBe(9);
    expect(m.alarm?.code).toBe(5);
    run(m, ["$X", "G38.3 Z-10 F100"]);
    expect(m.alarm).toBeNull();
    expect(m.probeResult!.hit).toBe(false);
    run(m, [...PREAMBLE, "M6 T1", "G0 X10 Y10 Z3", "G38.2 Z-5 F60", "G38.4 Z3 F60"]);
    expect(m.alarm).toBeNull();
    expect(m.probeResult!.hit).toBe(true);
  });
  test("G38.2 starting in contact → ALARM:4", () => {
    const m = machine();
    run(m, [...PREAMBLE, "M6 T1", "G0 X10 Y10 Z3", "G38.2 Z-5 F60", "G10 L20 P1 Z0", "M3 S20000", "G1 Z-0.1 F50"]);
    expect(run(m, ["G38.2 Z-2 F50"])[0]!.ok).toBe(false);
    expect(m.alarm?.code).toBe(4);
  });
  test("G32 builds a bilinear height map; cuts follow the warp (M370/M374/M375)", () => {
    const m = machine();
    const base = [...PREAMBLE, "M6 T1", "G0 X0 Y0 Z3", "G38.2 Z-5 F60", "G10 L20 P1 Z0", "G0 Z2"];
    expect(failures(run(m, [...base, "G32 X0 Y0 A80 B60 I6 J5 H2 F100"]))).toEqual([]);
    expect(m.comp).not.toBeNull();
    expect(m.recorder.probes.filter((p) => p.kind === "grid").length).toBe(30);
    const hm = m.recorder.heightMap!;
    expect(hm.nx).toBe(6);
    // map values match the true surface (relative to the Z0 probe point) at the nodes
    const ref = m.world.surfaceAt(80, 60).z;
    const node = m.world.surfaceAt(80 + 80, 60 + 60).z - ref;
    expect(hm.values[hm.values.length - 1]!).toBeCloseTo(node, 3);
    // isolation-depth cut across the board stays within a few µm of 0.05 mm
    run(m, ["M3 S24000", "G0 X0 Y0", "G1 Z-0.05 F60", "G1 X80 Y60 F300", "G1 X0 Y60", "G1 X80 Y0", "G0 Z2"]);
    const d = m.recorder.depthFor(1).lateral;
    expect(d.min).toBeGreaterThan(0.045);
    expect(d.max).toBeLessThan(0.055);
    expect(m.recorder.depthFor(1).surface.max - m.recorder.depthFor(1).surface.min).toBeGreaterThan(0.02);
    // save, clear, reload
    run(m, ["M374", "M370"]);
    expect(m.comp).toBeNull();
    run(m, ["M375"]);
    expect(m.comp).not.toBeNull();
  });
  test("without autolevel the same cut depth varies with the warp", () => {
    const m = machine();
    run(m, [...PREAMBLE, "M6 T1", "G0 X0 Y0 Z3", "G38.2 Z-5 F60", "G10 L20 P1 Z0", "G0 Z2", "M3 S24000", "G1 Z-0.05 F60", "G1 X80 Y60 F300", "G0 Z2"]);
    const d = m.recorder.depthFor(1).lateral;
    expect(d.max - d.min).toBeGreaterThan(0.01);
  });
  test("cut warnings: spindle off, rapid into material", () => {
    const m = machine();
    run(m, [...PREAMBLE, "M6 T1", "G0 X10 Y10 Z1", "G1 Z-0.2 F60", "G1 X20 F300", "G0 X30"]);
    const keys = [...m.recorder.warnings.keys()];
    expect(keys).toContain("feed move into material with the spindle stopped");
    expect(keys).toContain("rapid (G0) move below the material surface");
  });
});
