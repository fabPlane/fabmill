import { describe, expect, test } from "bun:test";
import { evaluateExpression, gerberToPolygons, parseGerber, ringArea, type Polygon } from "../src";

const HEADER = "%FSLAX46Y46*%\n%MOMM*%\n%LPD*%\n";

function area(polys: Polygon[]): number {
  return polys.reduce(
    (a, p) =>
      a + Math.abs(ringArea(p.outer)) - p.holes.reduce((h, r) => h + Math.abs(ringArea(r)), 0),
    0,
  );
}

const ROUND_RECT = `%AMRoundRect*
0 Rectangle with rounded corners*
0 $1 Rounding radius*
4,1,4,$2,$3,$4,$5,$6,$7,$8,$9,$2,$3,0*
1,1,$1+$1,$2,$3*
1,1,$1+$1,$4,$5*
1,1,$1+$1,$6,$7*
1,1,$1+$1,$8,$9*
20,1,$1+$1,$2,$3,$4,$5,0*
20,1,$1+$1,$4,$5,$6,$7,0*
20,1,$1+$1,$6,$7,$8,$9,0*
20,1,$1+$1,$8,$9,$2,$3,0*%
`;

describe("macro expressions", () => {
  test("arithmetic, precedence, unary minus, variables", () => {
    const vars = new Map([
      [1, 0.25],
      [2, 3],
    ]);
    expect(evaluateExpression("$1+$1", vars)).toBeCloseTo(0.5);
    expect(evaluateExpression("1+2x3", vars)).toBe(7);
    expect(evaluateExpression("(1+2)x3", vars)).toBe(9);
    expect(evaluateExpression("-$2x2", vars)).toBe(-6);
    expect(evaluateExpression("$2/-2", vars)).toBe(-1.5);
    expect(evaluateExpression("$9", vars)).toBe(0);
  });
});

describe("parseGerber", () => {
  test("RoundRect macro evaluates $1+$1 and renders a rounded rectangle", () => {
    const src = `${HEADER}${ROUND_RECT}%ADD10RoundRect,0.250000X0.375000X0.625000X-0.375000X0.625000X-0.375000X-0.625000X0.375000X-0.625000X0*%
D10*
X10000000Y5000000D03*
M02*`;
    const layer = parseGerber(src);
    expect(layer.warnings).toEqual([]);
    const ap = layer.apertures.get(10);
    expect(ap?.kind).toBe("macro");
    if (ap?.kind !== "macro") throw new Error("expected macro");
    const circles = ap.primitives.filter((p) => p.kind === "circle");
    expect(circles).toHaveLength(4);
    expect(circles[0]).toMatchObject({ diameter: 0.5, x: 0.375, y: 0.625 });
    expect(ap.primitives.filter((p) => p.kind === "vectorLine")).toHaveLength(4);

    const polys = gerberToPolygons(layer);
    expect(polys).toHaveLength(1);
    // 1.25 x 1.75 pad with 0.25 corner radius: area = w*h - (4 - pi) r^2
    expect(area(polys)).toBeCloseTo(1.25 * 1.75 - (4 - Math.PI) * 0.0625, 2);
    const xs = polys[0]!.outer.map((p) => p.x);
    expect(Math.min(...xs)).toBeCloseTo(10 - 0.625, 2);
    expect(Math.max(...xs)).toBeCloseTo(10 + 0.625, 2);
  });

  test("variable assignment and exposure off in macros", () => {
    const src = `${HEADER}%AMDONUT*
$3=$1/2*
1,1,$1,0,0*
1,0,$3,0,0*%
%ADD11DONUT,2*%
D11*
X0Y0D03*
M02*`;
    const layer = parseGerber(src);
    const polys = gerberToPolygons(layer);
    expect(polys).toHaveLength(1);
    expect(polys[0]!.holes).toHaveLength(1);
    expect(area(polys)).toBeCloseTo(Math.PI * (1 - 0.25), 2);
  });

  test("standard apertures and D03 flashes", () => {
    const src = `${HEADER}%ADD10C,1.000000*%
%ADD11R,2.000000X1.000000*%
%ADD12O,2.000000X1.000000*%
%ADD13P,2.000000X4X0*%
%ADD14C,1.000000X0.400000*%
D10*
X0Y0D03*
D11*
X5000000Y0D03*
D12*
X10000000Y0D03*
D13*
X15000000Y0D03*
D14*
X20000000Y0D03*
M02*`;
    const layer = parseGerber(src);
    expect(layer.objects.filter((o) => o.kind === "flash")).toHaveLength(5);
    const polys = gerberToPolygons(layer);
    expect(polys).toHaveLength(5);
    const byX = (x: number): Polygon =>
      polys.find((p) => Math.abs(p.outer.reduce((a, q) => a + q.x, 0) / p.outer.length - x) < 0.3)!;
    expect(area([byX(0)])).toBeCloseTo(Math.PI * 0.25, 2);
    expect(area([byX(5)])).toBeCloseTo(2, 4);
    expect(area([byX(10)])).toBeCloseTo(1 + Math.PI * 0.25, 2);
    expect(area([byX(15)])).toBeCloseTo(2, 3); // square with 2 mm diagonal
    expect(byX(20).holes).toHaveLength(1);
  });

  test("regions G36/G37 with keyhole contour keep the hole", () => {
    // 10x10 square with a 4x4 hole cut in through a zero-width keyhole slit.
    const src = `${HEADER}G36*
X0Y0D02*
G01*
X10000000Y0D01*
X10000000Y10000000D01*
X0Y10000000D01*
X0Y5000000D01*
X3000000Y5000000D01*
X3000000Y7000000D01*
X7000000Y7000000D01*
X7000000Y3000000D01*
X3000000Y3000000D01*
X3000000Y5000000D01*
X0Y5000000D01*
X0Y0D01*
G37*
M02*`;
    const layer = parseGerber(src);
    expect(layer.objects).toHaveLength(1);
    expect(layer.objects[0]!.kind).toBe("region");
    const polys = gerberToPolygons(layer);
    expect(area(polys)).toBeCloseTo(100 - 16, 3);
  });

  test("clockwise regions are normalised before union", () => {
    const src = `${HEADER}G36*
X0Y0D02*
G01*
X0Y2000000D01*
X2000000Y2000000D01*
X2000000Y0D01*
X0Y0D01*
G37*
M02*`;
    expect(area(gerberToPolygons(parseGerber(src)))).toBeCloseTo(4, 4);
  });

  test("G75 multi-quadrant arcs: G03 full circle and G02 half circle stroke", () => {
    const src = `${HEADER}%ADD10C,0.100000*%
G75*
G36*
X1000000Y0D02*
G03*
X1000000Y0I-1000000J0D01*
G37*
G01*
D10*
X10000000Y0D02*
G02*
X12000000Y0I1000000J0D01*
M02*`;
    const layer = parseGerber(src);
    const region = layer.objects[0]!;
    expect(region.kind).toBe("region");
    if (region.kind !== "region") throw new Error();
    const seg = region.contours[0]![0]!;
    expect(seg.kind).toBe("arc");
    if (seg.kind !== "arc") throw new Error();
    expect(seg.center).toEqual({ x: 0, y: 0 });
    expect(seg.clockwise).toBe(false);
    const polys = gerberToPolygons(layer);
    const disc = polys.find((p) => p.outer.every((q) => q.x < 2))!;
    expect(area([disc])).toBeCloseTo(Math.PI, 1);
    // Half circle of radius 1 (G02 from (10,0) to (12,0) about (11,0) goes over the top).
    const arc = polys.find((p) => p.outer.some((q) => q.x > 9))!;
    expect(Math.max(...arc.outer.map((q) => q.y))).toBeCloseTo(1.05, 2);
    expect(Math.min(...arc.outer.map((q) => q.y))).toBeGreaterThan(-0.06);
    expect(area([arc])).toBeCloseTo(Math.PI * 1 * 0.1 + Math.PI * 0.05 * 0.05, 2);
  });

  test("G74 single-quadrant arcs pick the right centre", () => {
    const src = `${HEADER}%ADD10C,0.100000*%
G74*
D10*
X1000000Y0D02*
G03*
X0Y1000000I1000000J0D01*
M02*`;
    const layer = parseGerber(src);
    const stroke = layer.objects[0]!;
    if (stroke.kind !== "stroke") throw new Error();
    const seg = stroke.segments[0]!;
    if (seg.kind !== "arc") throw new Error("expected arc");
    expect(seg.center.x).toBeCloseTo(0);
    expect(seg.center.y).toBeCloseTo(0);
  });

  test("LPC clear polarity subtracts from earlier dark geometry", () => {
    const src = `${HEADER}%ADD10R,4.000000X4.000000*%
%ADD11C,1.000000*%
D10*
X0Y0D03*
%LPC*%
D11*
X0Y0D03*
%LPD*%
D11*
X10000000Y0D03*
M02*`;
    const polys = gerberToPolygons(parseGerber(src));
    expect(polys).toHaveLength(2);
    const square = polys.find((p) => p.holes.length === 1)!;
    expect(area([square])).toBeCloseTo(16 - Math.PI * 0.25, 2);
  });

  test("inch units and trailing-zero-omitted coordinates convert to mm", () => {
    const src = `%FSTAX24Y24*%
%MOIN*%
%ADD10C,0.0100*%
D10*
X01Y01D02*
X02Y01D01*
M02*`;
    const layer = parseGerber(src);
    expect(layer.sourceUnits).toBe("in");
    const stroke = layer.objects[0]!;
    if (stroke.kind !== "stroke") throw new Error();
    const seg = stroke.segments[0]!;
    expect(seg.from.x).toBeCloseTo(25.4, 6);
    expect(seg.to.x).toBeCloseTo(50.8, 6);
    const ap = layer.apertures.get(10);
    expect(ap).toEqual({ kind: "circle", diameter: 0.254 });
  });

  test("bare coordinates reuse the modal D code; strokes chain", () => {
    const src = `${HEADER}%ADD10C,0.200000*%
D10*
X0Y0D02*
X1000000Y0D01*
X1000000Y1000000*
X2000000Y1000000*
M02*`;
    const layer = parseGerber(src);
    expect(layer.objects).toHaveLength(1);
    const s = layer.objects[0]!;
    if (s.kind !== "stroke") throw new Error();
    expect(s.segments).toHaveLength(3);
  });

  test("unsupported commands warn instead of throwing; attributes are ignored", () => {
    const src = `%TF.FileFunction,Copper,L1,Top*%
${HEADER}%TA.AperFunction,SMDPad*%
%ADD10C,1*%
%TD*%
%LMXY*%
%TO.N,GND*%
D10*
X0Y0D03*
M02*`;
    const layer = parseGerber(src);
    expect(layer.objects).toHaveLength(1);
    expect(layer.warnings.some((w) => w.includes("LMXY"))).toBe(true);
  });

  test("step and repeat duplicates the block", () => {
    const src = `${HEADER}%ADD10C,1*%
%SRX2Y3I5.0J5.0*%
D10*
X0Y0D03*
%SR*%
M02*`;
    expect(parseGerber(src).objects).toHaveLength(6);
  });

  test("real EDA F_Cu parses without warnings", async () => {
    const text = await Bun.file(
      new URL("../../../examples/a13-2l/REVH_MAIN_A13_2L-F_Cu.gtl", import.meta.url),
    ).text();
    const layer = parseGerber(text);
    expect(layer.warnings).toEqual([]);
    expect(layer.objects.filter((o) => o.kind === "region").length).toBe(4);
    expect(gerberToPolygons(layer).length).toBeGreaterThan(10);
  });
});
