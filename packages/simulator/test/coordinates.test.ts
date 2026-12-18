import { describe, expect, test } from "bun:test";
import { failures, machine, run } from "./helpers";

describe("coordinate systems and limits", () => {
  test("G10 L2 / G54-G59 / G53", () => {
    const m = machine();
    expect(failures(run(m, ["G10 L2 P1 X10 Y20 Z-30", "G10 L2 P2 X100 Y100 Z-10", "G54 G0 X1 Y1 Z1"]))).toEqual([]);
    expect(m.pos).toEqual({ x: 11, y: 21, z: -29 });
    run(m, ["G55 G0 X0 Y0 Z0"]);
    expect(m.pos).toEqual({ x: 100, y: 100, z: -10 });
    run(m, ["G53 G0 X5 Y5 Z-1"]);
    expect(m.pos).toEqual({ x: 5, y: 5, z: -1 });
    expect(m.snapshot().wpos).toEqual({ x: -95, y: -95, z: 9 });
  });
  test("G10 L20 sets the current position; G92 offsets", () => {
    const m = machine();
    run(m, ["G0 X40 Y30", "G10 L20 P1 X0 Y0"]);
    expect(m.snapshot().wpos.x).toBeCloseTo(0, 9);
    expect(m.wcs[0]).toMatchObject({ x: 40, y: 30 });
    run(m, ["G92 X5", "G0 X0"]);
    expect(m.pos.x).toBeCloseTo(35, 9);
    run(m, ["G92.1"]);
    expect(m.snapshot().wpos.x).toBeCloseTo(-5, 9);
  });
  test("soft limits raise ALARM:2 and lock out further G-code", () => {
    const m = machine();
    const rs = run(m, ["G0 X350", "G0 X10"]);
    expect(rs.map((r) => r.code)).toEqual([9, 9]);
    expect(m.alarm?.code).toBe(2);
    expect(m.pos.x).toBe(0); // nothing moved
    run(m, ["$X", "G0 X10"]);
    expect(m.pos.x).toBe(10);
  });
  test("hard limits trip when soft limits are disabled", () => {
    const m = machine();
    m.preset.softLimits = false;
    run(m, ["G1 X310 F3000"]);
    expect(m.alarm?.code).toBe(1);
    expect(m.pos.x).toBeLessThanOrEqual(300.1); // stops within one tick past the switch
  });
  test("homing ($H, G28.2) returns to home and clears alarms; G28 goes via safe Z", () => {
    const m = machine();
    run(m, ["G0 X100 Y100 Z-20", "M112", "$H"]);
    expect(m.alarm).toBeNull();
    expect(m.homed).toBe(true);
    expect(m.pos).toEqual({ x: 0, y: 0, z: 0 });
    run(m, ["G0 X50 Y50 Z-20", "G28"]);
    expect(m.pos).toEqual({ x: 0, y: 0, z: 0 });
    const zFirst = m.recorder.segments.at(-2)!;
    expect(zFirst.b.z).toBe(0);
  });
  test("jog ($J=) respects travel and can be cancelled", () => {
    const m = machine();
    const rs = run(m, ["$J=G91 X400 F1000", "$J=G91 X10 Y5 F1000"]);
    expect(rs.map((r) => r.code ?? 0)).toEqual([15, 0]);
    expect(m.pos).toMatchObject({ x: 10, y: 5 });
    m.submit("$J=G91 X100 F600");
    m.advance(500);
    m.jogCancel();
    m.runUntilIdle();
    expect(m.pos.x).toBeLessThan(20);
  });
  test("soft reset during motion → ALARM:3", () => {
    const m = machine();
    m.submit("G1 X100 F600");
    m.advance(300);
    m.softReset();
    expect(m.alarm?.code).toBe(3);
    expect(m.pos.x).toBeGreaterThan(0);
    expect(m.pos.x).toBeLessThan(100);
  });
});
