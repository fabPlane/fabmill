import { describe, expect, test } from "bun:test";
import { failures, machine, run } from "./helpers";

describe("G-code interpreter", () => {
  test("G20/G21 units and G90/G91 distance modes", () => {
    const m = machine();
    expect(failures(run(m, ["G20 G90 G0 X1 Y2", "G91 G0 X1", "G21 G90"]))).toEqual([]);
    expect(m.pos.x).toBeCloseTo(50.8, 9);
    expect(m.pos.y).toBeCloseTo(50.8, 9);
  });
  test("G2/G3 arcs with I/J and R, helical Z", () => {
    const m = machine();
    expect(failures(run(m, ["G0 X50 Y50 Z-10", "G17 G2 X60 Y50 I5 J0 F600", "G3 X50 Y50 R5", "G2 X50 Y50 I5 J0 Z-12"]))).toEqual([]);
    expect(m.pos).toEqual({ x: 50, y: 50, z: -12 });
    // the CW semicircle from (50,50) to (60,50) passes through y≈55
    const ys = m.recorder.segments.map((s) => s.b.y);
    expect(Math.max(...ys)).toBeCloseTo(55, 2);
    expect(Math.min(...ys)).toBeCloseTo(45, 2);
  });
  test("bad arc geometry and unknown codes are errors, not crashes", () => {
    const m = machine();
    const rs = run(m, ["G0 X50 Y50", "G2 X70 Y50 I1 J0 F100", "G87", "M123", "Q", "G1 X10"]);
    expect(rs.map((r) => r.code ?? 0)).toEqual([0, 33, 20, 20, 1, 0]);
    expect(m.recorder.errors().length).toBe(4);
  });
  test("G1 without a feed rate → error:22", () => {
    const rs = run(machine(), ["G1 X10"]);
    expect(rs[0]!.code).toBe(22);
  });
  test("comments are ignored and CAM tool headers register tools", () => {
    const m = machine();
    expect(failures(run(m, ["(TOOL T7 D0.45 DRILL tiny drill)", "G0 X1 ; comment", "( only a comment )"]))).toEqual([]);
    expect(m.recorder.tools.get(7)).toMatchObject({ diameter: 0.45, kind: "drill" });
  });
  test("M0 pause waits for cycle start when not auto-resuming", () => {
    const m = machine("fabmill-v1", { autoResume: false });
    const rs = run(m, ["G0 X10", "M0", "G0 X20"]);
    expect(rs.length).toBe(1);
    expect(m.stateName()).toBe("Hold:0");
    m.cycleStart();
    m.runUntilIdle();
    expect(m.pos.x).toBe(20);
  });
  test("spindle M3 waits for spin-up; M5 ramps down", () => {
    const m = machine();
    run(m, ["M6 T1", "M3 S30000"]);
    expect(m.spindleRpm).toBe(30000);
    expect(m.recorder.time.spindle).toBeCloseTo(1000, -1); // 30000 rpm at 30000 rpm/s
    run(m, ["M5"]);
    expect(m.spindleRpm).toBe(0);
  });
  test("aux outputs: Carvera vacuum/light codes and Grbl coolant", () => {
    const m = machine();
    run(m, ["M801", "M821", "M7"]);
    expect(m.outputs).toMatchObject({ vacuum: true, light: true, air: true, mist: true });
    run(m, ["M802", "M822", "M9"]);
    expect(m.outputs).toMatchObject({ vacuum: false, light: false, air: false });
    run(m, ["M8"]);
    expect(m.outputs.vacuum).toBe(true);
  });
  test("M112 e-stop alarms; G-code is locked until M999/$X", () => {
    const m = machine();
    const rs = run(m, ["M112", "G0 X5", "M999", "G0 X5"]);
    expect(rs.map((r) => r.code ?? 0)).toEqual([9, 9, 0, 0]);
    expect(m.pos.x).toBe(5);
  });
});
