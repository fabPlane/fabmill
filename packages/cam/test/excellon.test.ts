import { describe, expect, test } from "bun:test";
import { excellonToJob, parseExcellon } from "../src";

describe("parseExcellon", () => {
  test("metric decimal file with T01F..S..C.. tool definitions", () => {
    const d = parseExcellon(`M48
; comment
METRIC,TZ
T01F00S00C0.800
T2C1.0
%
G90
G05
T01
X10.5Y-3.25
Y4.0
T2
X1.0Y2.0
M30`);
    expect(d.units).toBe("mm");
    expect(d.tools).toEqual([
      { number: 1, diameterMm: 0.8 },
      { number: 2, diameterMm: 1 },
    ]);
    expect(d.holes).toEqual([
      { tool: 1, x: 10.5, y: -3.25 },
      { tool: 1, x: 10.5, y: 4 },
      { tool: 2, x: 1, y: 2 },
    ]);
    expect(d.warnings).toEqual([]);
  });

  test("metric implicit coordinates default to 3.3", () => {
    const d = parseExcellon(`M48
METRIC,TZ
T1C0.5
%
T1
X12500Y-3000
M30`);
    expect(d.holes[0]).toEqual({ tool: 1, x: 12.5, y: -3 });
  });

  test("inch LZ (trailing zeros suppressed) uses 2.4 from the left", () => {
    const d = parseExcellon(`M48
INCH,LZ
T1C0.0350
%
T1
X01Y0025
X-015Y01
M30`);
    expect(d.units).toBe("in");
    expect(d.tools[0]!.diameterMm).toBeCloseTo(0.889, 6);
    expect(d.holes[0]!.x).toBeCloseTo(25.4, 6); // "01" -> 01.0000 in
    expect(d.holes[0]!.y).toBeCloseTo(0.25 * 25.4, 6); // "0025" -> 00.2500 in
    expect(d.holes[1]!.x).toBeCloseTo(-1.5 * 25.4, 6);
  });

  test("inch TZ (leading zeros suppressed) aligns from the right", () => {
    const d = parseExcellon(`M48
INCH,TZ
T1C0.0400
%
T1
X10000Y2500
X-15000Y100
M30`);
    expect(d.holes[0]!.x).toBeCloseTo(25.4, 6);
    expect(d.holes[0]!.y).toBeCloseTo(6.35, 6);
    expect(d.holes[1]!.x).toBeCloseTo(-38.1, 6);
    expect(d.holes[1]!.y).toBeCloseTo(0.254, 6);
  });

  test("explicit format in the units line", () => {
    const d = parseExcellon(`M48
METRIC,LZ,000.00
T1C1.0
%
T1
X0105Y002
M30`);
    expect(d.holes[0]!.x).toBeCloseTo(10.5, 6);
    expect(d.holes[0]!.y).toBeCloseTo(2, 6); // 002 -> 002.00
  });

  test("G85 slots are recorded (and machined, no warning)", () => {
    const d = parseExcellon(`M48
METRIC
T1C1.0
%
T1
X1.0Y1.0G85X3.0Y1.0
M30`);
    expect(d.slots).toEqual([{ tool: 1, x1: 1, y1: 1, x2: 3, y2: 1 }]);
    expect(d.warnings).toEqual([]);
  });

  test("real EDA drill file: 8 holes of 0.3 mm", async () => {
    const text = await Bun.file(
      new URL("../../../examples/a13-2l/REVH_MAIN_A13_2L.drl", import.meta.url),
    ).text();
    const d = parseExcellon(text);
    expect(d.warnings).toEqual([]);
    expect(d.tools).toEqual([{ number: 1, diameterMm: 0.3 }]);
    expect(d.holes).toHaveLength(8);
    expect(d.holes[0]).toEqual({ tool: 1, x: 63.85, y: -67.65 });
  });
});

describe("excellonToJob", () => {
  test("drill-only program with one block per size", () => {
    const r = excellonToJob(`M48
METRIC
T1C0.8
T2C1.0
%
T1
X10.0Y10.0
X20.0Y20.0
T2
X15.0Y10.0
M30`);
    expect(r.sourceOffset).toEqual({ x: 10, y: 10 });
    const g = r.gcode;
    expect(g).toContain("M6 T2");
    expect(g).toContain("M6 T4");
    expect(g.filter((l) => l.startsWith("G1 Z-1.8"))).toHaveLength(3);
    expect(g.at(-1)).toBe("M30");
    expect(r.job.operations.filter((o) => o.kind === "drill")).toHaveLength(2);
  });
});
