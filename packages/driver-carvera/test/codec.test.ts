import { describe, expect, test } from "bun:test";
import { crc16Xmodem } from "@fab-mill/core";
import {
  FrameDecoder,
  FrameType,
  MAX_FRAME_LEN,
  assertNotDangerous,
  decodeFrame,
  encodeFrame,
  escapeArg,
  haltText,
  parseAlarmLine,
  parseCarveraStatus,
  parseModelReply,
  unescapeArg,
} from "../src/index";

const hexBytes = (s: string) => Uint8Array.from(s.split(" ").map((h) => parseInt(h, 16)));

describe("makera frame codec", () => {
  test("report vector 1 (real-time '?'): the report's CRC bytes are swapped", () => {
    // A commonly quoted vector is `86 68 00 04 A1 3F 33 35 55 AA`. Recomputing
    // CRC-16/XMODEM over LEN+TYPE+PAYLOAD (00 04 A1 3F) gives 0x3533, so big-endian on the wire
    // is 35 33. The report transposed the two CRC bytes; the corrected frame is asserted here.
    expect(crc16Xmodem(hexBytes("00 04 A1 3F"))).toBe(0x3533);
    const frame = encodeFrame(FrameType.CTRL_SINGLE, Uint8Array.of(0x3f));
    expect(Array.from(frame)).toEqual(Array.from(hexBytes("86 68 00 04 A1 3F 35 33 55 AA")));
    // The vector exactly as printed in the report fails CRC verification.
    const d = new FrameDecoder();
    expect(d.push(hexBytes("86 68 00 04 A1 3F 33 35 55 AA"))).toEqual([]);
    expect(d.stats.badCrc).toBe(1);
  });

  test("report vector 2 ('version') is correct", () => {
    const expected = hexBytes("86 68 00 0A A2 76 65 72 73 69 6F 6E CC A0 55 AA");
    expect(Array.from(encodeFrame(FrameType.CTRL_MULTI, "version"))).toEqual(Array.from(expected));
    const f = decodeFrame(expected);
    expect(f.type).toBe(0xa2);
    expect(new TextDecoder().decode(f.payload)).toBe("version");
  });

  test("round trip, byte-by-byte split and garbage prefix", () => {
    const payloads = ["G0 X1 Y2", "", "x".repeat(500), "ok\n"];
    const stream: Uint8Array[] = [Uint8Array.of(0x00, 0x86, 0x41, 0x68, 0x55, 0xaa, 0x86)];
    for (const p of payloads) stream.push(encodeFrame(FrameType.NORMAL_INFO, p));
    const all = new Uint8Array(stream.reduce((n, s) => n + s.length, 0));
    let o = 0;
    for (const s of stream) {
      all.set(s, o);
      o += s.length;
    }
    const d = new FrameDecoder();
    const out = [];
    for (const b of all) out.push(...d.push(Uint8Array.of(b)));
    expect(out.map((f) => new TextDecoder().decode(f.payload))).toEqual(payloads);
    expect(out.every((f) => f.type === FrameType.NORMAL_INFO)).toBe(true);
    expect(d.stats.badCrc).toBe(0);
  });

  test("corrupted CRC is rejected and the decoder resyncs on the next frame", () => {
    const bad = encodeFrame(FrameType.STATUS_RES, "<Idle|MPos:0,0,0>");
    bad[8] = bad[8]! ^ 0x01; // flip a payload bit
    const good = encodeFrame(FrameType.NORMAL_INFO, "ok\n");
    const d = new FrameDecoder();
    const frames = d.push(new Uint8Array([...bad, ...good]));
    expect(frames.length).toBe(1);
    expect(frames[0]!.type).toBe(FrameType.NORMAL_INFO);
    expect(d.stats.badCrc).toBe(1);
  });

  test("bad footer and oversized LEN are rejected", () => {
    const f = encodeFrame(FrameType.NORMAL_INFO, "hello");
    f[f.length - 1] = 0x00;
    const d = new FrameDecoder();
    expect(d.push(f)).toEqual([]);
    expect(d.stats.badFrames).toBe(1);
    const big = Uint8Array.of(0x86, 0x68, (MAX_FRAME_LEN + 1) >> 8, (MAX_FRAME_LEN + 1) & 0xff, 0x90);
    const d2 = new FrameDecoder();
    d2.push(big);
    expect(d2.stats.badFrames).toBe(1);
    expect(() => encodeFrame(FrameType.CTRL_MULTI, new Uint8Array(MAX_FRAME_LEN))).toThrow();
  });
});

describe("escaping", () => {
  test("special characters", () => {
    expect(escapeArg("my file?*!~.nc")).toBe("my\x01file\x02\x03\x04\x05.nc");
    expect(escapeArg("C:\\jobs\\a b.nc")).toBe("C:/jobs/a\x01b.nc");
    expect(unescapeArg(escapeArg("a b?c*d!e~f"))).toBe("a b?c*d!e~f");
  });
});

describe("status parser", () => {
  test("full Carvera status line", () => {
    const s = parseCarveraStatus(
      "<Pause|MPos:10.5000,20.0000,-5.2500,0.0000,0.0000|WPos:1.0000,2.0000,3.0000,0.0000,0.0000|F:300.000,500.000,100|S:12000,12000,100,1,25.0,30.0,0,0,0|T:2,2.8710|W:4.10|L:0,0,0,0,1.0|P:120,45,33|A:2|H:10|C:1,4,0,1>",
    )!;
    expect(s.state).toBe("hold");
    expect(s.rawState).toBe("Pause");
    expect(s.mpos).toEqual({ x: 10.5, y: 20, z: -5.25 });
    expect(s.wpos).toEqual({ x: 1, y: 2, z: 3 });
    expect(s.feed).toBe(300);
    expect(s.spindleRpm).toBe(12000);
    expect(s.tool).toBe(2);
    expect(s.tlo).toBeCloseTo(2.871);
    expect(s.outputs?.vacuum).toBe(true);
    expect(s.alarm).toBe(haltText(10));
    expect(s.progress).toBeCloseTo(0.45);
    expect(s.extras).toMatchObject({ halt: 10, atcState: 2, model: 1, funcSetting: 4 });
  });

  test("minimal and Tool state lines", () => {
    expect(parseCarveraStatus("<Idle>")!.state).toBe("idle");
    expect(parseCarveraStatus("<Tool|MPos:1,2,3,0,0>")!.state).toBe("tool");
    expect(parseCarveraStatus("ok")).toBeNull();
  });

  test("model / alarm replies", () => {
    expect(parseModelReply("model = C1, 1, 4, 0")).toEqual({ model: "C1", machineModel: 1, funcSetting: 4, hasAtc: true });
    expect(parseModelReply("model = CA1, 2, 0, 0")!.hasAtc).toBe(false);
    expect(parseAlarmLine("ALARM:10 Soft limit")).toEqual({ code: "10", message: "Soft limit" });
  });
});

describe("dangerous commands", () => {
  test("refused without allowDangerous", () => {
    for (const l of ["M498.2", "config-default", "M885", "m887", "upload /sd/firmware.bin"]) {
      expect(() => assertNotDangerous([l], false)).toThrow(/refused/);
      expect(() => assertNotDangerous([l], true)).not.toThrow();
    }
    expect(() => assertNotDangerous(["M498", "M8", "M88", "G0 X885"], false)).not.toThrow();
  });
});
