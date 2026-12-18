import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { classifyFile, collectBoardFiles, runPcbPipeline, unzip, type RawFile } from "../src";

const A13 = new URL("../../../examples/a13-2l/", import.meta.url).pathname;

const folder = (dir: string): RawFile[] =>
  readdirSync(dir).map((n) => ({ name: n, data: new Uint8Array(readFileSync(join(dir, n))) }));

/** A minimal stored (uncompressed) zip writer for the test. */
function storedZip(files: Array<{ name: string; text: string }>): Uint8Array {
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const f of files) {
    const name = enc.encode(f.name);
    const data = enc.encode(f.text);
    const local = new Uint8Array(30 + name.length);
    const dv = new DataView(local.buffer);
    dv.setUint32(0, 0x04034b50, true);
    dv.setUint32(18, data.length, true);
    dv.setUint32(22, data.length, true);
    dv.setUint16(26, name.length, true);
    local.set(name, 30);
    const c = new Uint8Array(46 + name.length);
    const cv = new DataView(c.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, data.length, true);
    cv.setUint16(28, name.length, true);
    cv.setUint32(42, offset, true);
    c.set(name, 46);
    parts.push(local, data);
    central.push(c);
    offset += local.length + data.length;
  }
  const cdSize = central.reduce((n, c) => n + c.length, 0);
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);
  const all = [...parts, ...central, end];
  const out = new Uint8Array(all.reduce((n, p) => n + p.length, 0));
  let p = 0;
  for (const a of all) {
    out.set(a, p);
    p += a.length;
  }
  return out;
}

describe("board file detection", () => {
  test("layer roles from names and content", () => {
    expect(classifyFile("x-F_Cu.gtl", "")).toBe("copper-top");
    expect(classifyFile("x-Edge_Cuts.gm1", "")).toBe("edge");
    expect(classifyFile("x-PTH.drl", "M48\n")).toBe("drill-pth");
    expect(classifyFile("x-NPTH.drl", "M48\n")).toBe("drill-npth");
    expect(classifyFile("x-PTH-drl_map.gbr", "")).toBe("other");
    expect(classifyFile("x-B_Cu.gbl", "")).toBe("copper-bottom");
    expect(classifyFile("weird.gbr", "%TF.FileFunction,Profile,NP*%")).toBe("edge");
  });

  test(".zip archives are expanded", () => {
    const text = (n: string) => readFileSync(join(A13, n), "utf8");
    const zip = storedZip([
      { name: "gerbers/REVH_MAIN_A13_2L-F_Cu.gtl", text: text("REVH_MAIN_A13_2L-F_Cu.gtl") },
      { name: "gerbers/REVH_MAIN_A13_2L-Edge_Cuts.gm1", text: text("REVH_MAIN_A13_2L-Edge_Cuts.gm1") },
      { name: "gerbers/REVH_MAIN_A13_2L.drl", text: text("REVH_MAIN_A13_2L.drl") },
    ]);
    expect(unzip(zip).map((e) => e.name)).toHaveLength(3);
    const set = collectBoardFiles([{ name: "board.zip", data: zip }]);
    expect(set.copper?.name).toBe("REVH_MAIN_A13_2L-F_Cu.gtl");
    expect(set.edge).toBeDefined();
    expect(set.drills).toHaveLength(1);
    expect(set.notes).toEqual([]);
  });
});

describe("pipeline on the bundled A13 board", () => {
  for (const preset of ["fabmill-v1", "lpkf-s63"]) {
    test(preset, () => {
      const set = collectBoardFiles(folder(A13));
      const r = runPcbPipeline({ copper: set.copper!.text, edge: set.edge!.text, drills: set.drills, preset, name: "a13" });
      expect(r.sim.summary.ok).toBe(true);
      expect(r.sim.summary.warnings).toEqual([]);
      expect(r.checks.cutsInsideBoardPlusToolRadius).toBe(true);
      expect(r.placement.fits).toBe(true);
    });
  }
});

