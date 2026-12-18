import { describe, expect, test } from "bun:test";
import {
  applyHeightMap,
  depthPasses,
  fmt,
  GcodeProgram,
  HeightMap,
  orderPaths,
  tabIntervals,
  walkLoopWithTabs,
} from "../src";

describe("GcodeProgram", () => {
  test("formats numbers and only repeats F when it changes", () => {
    expect(fmt(1.23456789)).toBe("1.2346");
    expect(fmt(-0.00001)).toBe("0");
    expect(fmt(2)).toBe("2");
    const p = new GcodeProgram()
      .comment("hi (there)")
      .rapid({ x: 1, y: 2 })
      .feed({ z: -0.05 }, 60)
      .feed({ x: 3 }, 300)
      .feed({ x: 4 }, 300);
    expect(p.toLines()).toEqual([
      "(hi _there_)",
      "G0 X1 Y2",
      "G1 Z-0.05 F60",
      "G1 X3 F300",
      "G1 X4",
    ]);
  });
});

describe("HeightMap", () => {
  const map = new HeightMap({
    originX: 0,
    originY: 0,
    spacingX: 10,
    spacingY: 10,
    nx: 2,
    ny: 2,
    values: [0, 1, 2, 3],
  });
  test("bilinear interpolation with edge clamping", () => {
    expect(map.at(0, 0)).toBe(0);
    expect(map.at(10, 0)).toBe(1);
    expect(map.at(5, 5)).toBeCloseTo(1.5);
    expect(map.at(-5, -5)).toBe(0);
    expect(map.at(50, 50)).toBe(3);
  });
  test("applyHeightMap segments G1 moves and offsets Z", () => {
    const out = applyHeightMap(
      ["G32 X0 Y0 A1 B1 I2 J2", "G0 X0 Y0 Z1", "G1 Z-0.1 F60", "G1 X10 F300", "M5"],
      map,
      {
        maxSegmentMm: 2.5,
      },
    );
    expect(out[0]).toBe("G0 X0 Y0 Z1");
    expect(out[1]).toBe("G1 X0 Y0 Z-0.1 F60");
    expect(out.slice(2, 6)).toEqual([
      "G1 X2.5 Y0 Z0.15 F300",
      "G1 X5 Y0 Z0.4",
      "G1 X7.5 Y0 Z0.65",
      "G1 X10 Y0 Z0.9",
    ]);
    expect(out.at(-1)).toBe("M5");
  });
});

describe("toolpath helpers", () => {
  test("depth passes step down to full depth", () => {
    expect(depthPasses(1.8, 0.6)).toEqual([-0.6, -1.2, -1.8]);
    expect(depthPasses(1.0, 0.6)).toEqual([-0.6, -1]);
  });

  test("tabs raise Z over evenly spaced intervals", () => {
    const square = [
      { x: 0, y: 0 },
      { x: 10, y: 0 },
      { x: 10, y: 10 },
      { x: 0, y: 10 },
    ];
    const iv = tabIntervals(40, 4, 1, 1);
    expect(iv).toEqual([
      [4, 6],
      [14, 16],
      [24, 26],
      [34, 36],
    ]);
    const moves = walkLoopWithTabs(square, -1.8, -1.2, iv);
    expect(moves.filter((m) => m.z === -1.2 && m.x === 4 && m.y === 0)).toHaveLength(1);
    expect(moves.at(-1)).toEqual({ x: 0, y: 0, z: -1.8 });
    expect(tabIntervals(5, 4, 2, 1)).toEqual([]);
  });

  test("nearest-neighbour ordering rotates closed loops", () => {
    const loopA = {
      closed: true,
      points: [
        { x: 10, y: 10 },
        { x: 11, y: 10 },
        { x: 11, y: 11 },
      ],
    };
    const loopB = {
      closed: true,
      points: [
        { x: 5, y: 5 },
        { x: 1, y: 1 },
        { x: 1, y: 2 },
      ],
    };
    const ordered = orderPaths([loopA, loopB]);
    expect(ordered[0]!.points[0]).toEqual({ x: 1, y: 1 });
    expect(ordered[1]!.points[0]).toEqual({ x: 10, y: 10 });
  });
});
