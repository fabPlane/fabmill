import { describe, expect, test } from "bun:test";
import { parseProbe, parseStatusLine, toMachineStatus } from "../src";

describe("grbl status parsing", () => {
  test("MPos + WCO + FS + Ov + accessories", () => {
    const p = parseStatusLine("<Run|MPos:10.000,20.500,-3.000|Bf:15,128|FS:500,24000|WCO:5.000,5.000,-1.000|Ov:100,50,110|A:SF|T:2>");
    expect(p.state).toBe("Run");
    expect(p.buffer).toEqual({ blocks: 15, bytes: 128 });
    const st = toMachineStatus(p, { x: 0, y: 0, z: 0 });
    expect(st.state).toBe("run");
    expect(st.wpos).toEqual({ x: 5, y: 15.5, z: -2 });
    expect(st.feed).toBe(500);
    expect(st.spindleRpm).toBe(24000);
    expect(st.overrides).toEqual({ feed: 100, rapid: 50, spindle: 110 });
    expect(st.outputs?.vacuum).toBe(true);
    expect(st.tool).toBe(2);
  });
  test("WPos-only reports use the last WCO", () => {
    const st = toMachineStatus(parseStatusLine("<Hold:0|WPos:1.000,2.000,3.000|F:0>"), { x: 10, y: 10, z: 10 });
    expect(st.state).toBe("hold");
    expect(st.rawState).toBe("Hold:0");
    expect(st.mpos).toEqual({ x: 11, y: 12, z: 13 });
  });
  test("probe results", () => {
    expect(parseProbe("[PRB:1.000,2.000,-3.250:1]")).toEqual({ pos: { x: 1, y: 2, z: -3.25 }, hit: true });
    expect(parseProbe("[MSG:x]")).toBeNull();
  });
});
