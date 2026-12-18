import { describe, expect, test } from "bun:test";
import { junctionSpeed, makeMove, replan, stepMove, type MoveBlock } from "../src/motion";
import { failures, machine, run } from "./helpers";

const limits = { maxRate: { x: 3000, y: 3000, z: 1500 }, accel: { x: 500, y: 500, z: 200 }, junctionDeviation: 0.01 };

function simulate(blocks: MoveBlock[], dt = 0.002) {
  replan(blocks, limits.junctionDeviation, () => 1);
  let v = 0;
  let t = 0;
  let vmax = 0;
  for (const b of blocks) {
    for (let guard = 0; guard < 1e6; guard++) {
      const r = stepMove(b, v, dt, b.vNominal);
      b.done += r.ds;
      v = r.v;
      t += r.used;
      vmax = Math.max(vmax, v);
      if (r.finished) break;
    }
  }
  return { t, vmax, vEnd: v };
}

describe("trapezoidal kinematics", () => {
  test("long move reaches cruise speed; time matches the analytic trapezoid", () => {
    const b = makeMove({ x: 0, y: 0, z: 0 }, { x: 100, y: 0, z: 0 }, { feedMmMin: 1200, rapid: false, category: "cut" }, limits)!;
    const { t, vmax, vEnd } = simulate([b]);
    const v = 20; // mm/s
    const a = 500;
    const expected = 100 / v + v / a; // accel + decel phases add v/a in total
    expect(vmax).toBeCloseTo(v, 6);
    expect(t).toBeCloseTo(expected, 2);
    expect(vEnd).toBe(0);
  });
  test("short move is a triangle profile (never reaches cruise)", () => {
    const b = makeMove({ x: 0, y: 0, z: 0 }, { x: 0.5, y: 0, z: 0 }, { feedMmMin: 3000, rapid: false, category: "cut" }, limits)!;
    const { t, vmax } = simulate([b], 0.0002);
    expect(vmax).toBeLessThan(50);
    expect(t).toBeCloseTo(2 * Math.sqrt(0.5 / 500), 2);
  });
  test("per-axis limits cap Z speed and acceleration", () => {
    const b = makeMove({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: -10 }, { feedMmMin: 0, rapid: true, category: "rapid" }, limits)!;
    expect(b.vNominal).toBeCloseTo(25, 6);
    expect(b.accel).toBeCloseTo(200, 6);
  });
  test("junction deviation: collinear blocks keep speed, a reversal stops", () => {
    const a = makeMove({ x: 0, y: 0, z: 0 }, { x: 10, y: 0, z: 0 }, { feedMmMin: 1200, rapid: false, category: "cut" }, limits)!;
    const b = makeMove({ x: 10, y: 0, z: 0 }, { x: 20, y: 0, z: 0 }, { feedMmMin: 1200, rapid: false, category: "cut" }, limits)!;
    const c = makeMove({ x: 20, y: 0, z: 0 }, { x: 10, y: 0, z: 0 }, { feedMmMin: 1200, rapid: false, category: "cut" }, limits)!;
    expect(junctionSpeed(a, b, 0.01)).toBeCloseTo(20, 6);
    expect(junctionSpeed(b, c, 0.01)).toBe(0);
    const right = makeMove({ x: 10, y: 0, z: 0 }, { x: 10, y: 10, z: 0 }, { feedMmMin: 1200, rapid: false, category: "cut" }, limits)!;
    const j = junctionSpeed(a, right, 0.01);
    expect(j).toBeGreaterThan(0);
    expect(j).toBeLessThan(20);
    // Chained collinear segments run faster than stopping at each vertex.
    const chain = Array.from({ length: 10 }, (_, i) =>
      makeMove({ x: i, y: 0, z: 0 }, { x: i + 1, y: 0, z: 0 }, { feedMmMin: 1200, rapid: false, category: "cut" }, limits)!,
    );
    const single = makeMove({ x: 0, y: 0, z: 0 }, { x: 10, y: 0, z: 0 }, { feedMmMin: 1200, rapid: false, category: "cut" }, limits)!;
    expect(simulate(chain).t).toBeCloseTo(simulate([single]).t, 1);
  });
  test("machine clock: G4 dwell and feed move durations", () => {
    const m = machine();
    expect(failures(run(m, ["G4 P1.5"]))).toEqual([]);
    expect(m.clockMs).toBeGreaterThanOrEqual(1500);
    expect(m.recorder.time.dwell).toBeCloseTo(1500, 0);
    const t0 = m.recorder.totalTimeMs();
    run(m, ["G1 X60 F600"]);
    const dt = m.recorder.totalTimeMs() - t0;
    expect(dt).toBeGreaterThan(6000);
    expect(dt).toBeLessThan(6100);
  });
  test("feed hold decelerates to a stop and resume continues", () => {
    const m = machine();
    m.submit("G1 X100 F1200");
    m.advance(1000);
    expect(m.stateName()).toBe("Run");
    m.feedHold();
    m.advance(500);
    expect(m.stateName()).toBe("Hold:0");
    const x = m.pos.x;
    m.advance(500);
    expect(m.pos.x).toBe(x);
    m.cycleStart();
    m.runUntilIdle();
    expect(m.pos.x).toBeCloseTo(100, 9);
    expect(m.recorder.time.hold).toBeGreaterThan(0);
  });
});
