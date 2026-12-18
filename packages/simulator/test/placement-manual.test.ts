import { describe, expect, test } from "bun:test";
import { getPreset, placeBoardOnStock, runGcode } from "../src";

describe("board placement on the virtual stock", () => {
  test("a 52 × 96 mm board fits on the 160 × 110 mm fabmill-v1 stock (centred)", () => {
    const p = placeBoardOnStock(getPreset("fabmill-v1"), { width: 52, height: 96 });
    expect(p.fits).toBe(true);
    expect(p.resized).toBe(false);
    const s = p.stock;
    expect(p.workOrigin.x).toBeGreaterThanOrEqual(s.origin.x + p.margin);
    expect(p.workOrigin.y).toBeGreaterThanOrEqual(s.origin.y + p.margin);
    expect(p.workOrigin.x + 52).toBeLessThanOrEqual(s.origin.x + s.width - p.margin);
    expect(p.workOrigin.y + 96).toBeLessThanOrEqual(s.origin.y + s.height - p.margin);
    expect(p.preset.workOrigin).toEqual({ x: p.workOrigin.x, y: p.workOrigin.y });
  });

  test("a small board keeps the preset's suggested origin", () => {
    const pre = getPreset("lpkf-s63");
    const p = placeBoardOnStock(pre, { width: 60, height: 32.3 });
    expect(p.workOrigin.x).toBe(pre.workOrigin.x);
    expect(p.workOrigin.y).toBe(pre.workOrigin.y);
    expect(p.notes).toEqual([]);
  });

  test("a board larger than the panel grows the stock inside the travel", () => {
    const p = placeBoardOnStock(getPreset("fabmill-v1"), { width: 170, height: 120 });
    expect(p.resized).toBe(true);
    expect(p.fits).toBe(true);
    expect(p.stock.width).toBeGreaterThanOrEqual(180);
    expect(p.stock.origin.y + p.stock.height).toBeLessThanOrEqual(200);
  });
});

const job = (header: string) => [
  header,
  "(TOOL T1 D0.2 VBIT iso)",
  "G21 G90",
  "$H",
  "M6 T1",
  "M6 T12",
  "M6 T1",
  "M30",
];

describe("manual tool-change fallback", () => {
  test("a MANUAL tool outside the 10-slot rack is changed by the operator, no alarm 70", () => {
    const r = runGcode(job("(TOOL T12 D3.75 DRILL MANUAL drill 3.75mm)"), { preset: "fabmill-v1" });
    expect(r.summary.alarms).toEqual([]);
    expect(r.summary.ok).toBe(true);
    expect(r.summary.manualToolChanges).toBe(2); // insert T12, then remove it before T1 comes back
    expect(r.summary.toolChanges.map((t) => t.to)).toEqual([1, 12, 1]);
  });

  test("without the MANUAL flag the same tool still raises ATC alarm 70", () => {
    const r = runGcode(job("(TOOL T12 D3.75 DRILL drill 3.75mm)"), { preset: "fabmill-v1" });
    expect(r.summary.alarms.map((a) => a.code)).toContain(70);
  });
});

describe("trace timing", () => {
  test("segments carry monotonic times and their program line", () => {
    const r = runGcode(["G21 G90", "$H", "G0 X10 Y10", "G0 X20"], { preset: "fabmill-v1" });
    const segs = r.machine.recorder.segments;
    expect(segs.length).toBeGreaterThan(0);
    for (let i = 1; i < segs.length; i++) expect(segs[i]!.t0).toBeGreaterThanOrEqual(segs[i - 1]!.t0 - 1e-6);
    for (const s of segs) expect(s.t1).toBeGreaterThanOrEqual(s.t0);
    expect(segs.at(-1)!.line).toBe(4);
  });
});
