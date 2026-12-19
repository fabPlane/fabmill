import { describe, expect, test } from "bun:test";
import { crc16Xmodem, hex } from "@fab-mill/core";
import {
  createSimulator,
  decodeSmcu4,
  encodeMakeraFrame,
  encodeSmcu4,
  MakeraFrameDecoder,
  serveTcp,
  type LpkfSession,
} from "../src";

const enc = new TextEncoder();
const dec = new TextDecoder();
const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

describe("Makera binary framing (simulator side)", () => {
  test("encodes the report's vectors (first vector's CRC bytes corrected)", () => {
    // Report: "86 68 00 04 A1 3F 33 35 55 AA" — recomputed CRC-16/XMODEM is 0x3533.
    expect(hex(encodeMakeraFrame(0xa1, enc.encode("?")))).toBe("86 68 00 04 A1 3F 35 33 55 AA");
    expect(hex(encodeMakeraFrame(0xa2, enc.encode("version")))).toBe("86 68 00 0A A2 76 65 72 73 69 6F 6E CC A0 55 AA");
    expect(crc16Xmodem("123456789")).toBe(0x31c3);
  });
  test("decoder resyncs on garbage, handles split frames and rejects bad CRC", () => {
    const d = new MakeraFrameDecoder();
    const a = encodeMakeraFrame(0xa2, enc.encode("G0 X1"));
    const b = encodeMakeraFrame(0xa1, enc.encode("?"));
    const bad = encodeMakeraFrame(0xa2, enc.encode("M5"));
    bad[bad.length - 3] = (bad[bad.length - 3] ?? 0) ^ 0xff;
    const stream = new Uint8Array([0x01, 0x86, 0x00, ...a, ...bad, ...b]);
    const out = [...d.push(stream.subarray(0, 7)), ...d.push(stream.subarray(7))];
    expect(out.map((f) => [f.type, dec.decode(f.payload)])).toEqual([[0xa2, "G0 X1"], [0xa1, "?"]]);
    expect(d.badCrc).toBe(1);
  });
});

describe("protocol sessions over a virtual link", () => {
  test("grblHAL: banner, ok/error, status, $# and realtime hold", async () => {
    // The default clock runs as fast as possible. Use real-time simulation so
    // a faster runtime cannot finish the move before this test issues a hold.
    const sim = createSimulator({ timeScale: 1 });
    try {
      const { transport } = sim.connect("grblhal");
      let text = "";
      transport.onData((c) => (text += dec.decode(c)));
      await transport.write("G0 X10\nG1 X20\n$#\nG4 P0\n");
      await tick();
      expect(text).toContain("ok");
      expect(text).toContain("error:22");
      expect(text.indexOf("[G54:")).toBeGreaterThan(text.indexOf("error:22")); // queries answered in order
      await transport.write("G1 X200 F300\n");
      // Verify the protocol actually reports an active move before commanding hold.
      for (let i = 0; i < 50 && !/<Run\|MPos:/.test(text); i++) {
        await transport.write("?");
        await tick(10);
      }
      expect(text).toMatch(/<Run\|MPos:/);
      await transport.write("!");
      await tick(50);
      text = "";
      await transport.write("?");
      await tick(10);
      expect(text).toMatch(/^<Hold:[01]\|MPos:/);
      await transport.write("~");
      await transport.write(new Uint8Array([0x18]));
      await tick();
      expect(text).toContain("ALARM:3");
      expect(text).toContain("GrblHAL 1.1f");
    } finally {
      sim.stop();
    }
  });
  test("Carvera text mode: echo probe, version, ok, status line", async () => {
    const sim = createSimulator({ preset: "carvera-c1" });
    const { transport } = sim.connect("text");
    let text = "";
    transport.onData((c) => (text += dec.decode(c)));
    await transport.write("echo echo\nversion\nmodel\nG0 X10 Y10\n");
    for (let i = 0; i < 100 && !/<Idle/.test(text); i++) {
      await transport.write("?");
      await tick(10);
    }
    expect(text).toContain("echo: echo");
    expect(text).toContain("version = ");
    expect(text).toContain("model = C1, 1, 4");
    expect(text).toMatch(/<(Idle|Run)\|MPos:10\.0000,10\.0000,0\.0000,0\.0000,0\.0000\|WPos:/);
    expect(text).toContain("|C:1,4,0,1>");
    sim.stop();
  });
  test("Makera framed mode: ignores raw text, answers frames, M485 switches mode", async () => {
    const sim = createSimulator({ preset: "carvera-c1" });
    const { transport, session } = sim.connect("makera");
    const d = new MakeraFrameDecoder();
    const frames: Array<[number, string]> = [];
    transport.onData((c) => {
      for (const f of d.push(c)) frames.push([f.type, dec.decode(f.payload)]);
    });
    await transport.write("echo echo\n"); // legacy probe → no reply in framed mode
    await tick();
    expect(frames).toEqual([]);
    await transport.write(encodeMakeraFrame(0xa2, enc.encode("G0 X5")));
    await transport.write(encodeMakeraFrame(0xa1, enc.encode("?")));
    await tick();
    expect(frames[0]).toEqual([0x90, "ok\n"]);
    expect(frames[1]![0]).toBe(0x81);
    expect(frames[1]![1]).toMatch(/^<(Idle|Run)\|MPos:/);
    await transport.write(encodeMakeraFrame(0xa2, enc.encode("M485.1")));
    await tick();
    expect((session as unknown as { mode: string }).mode).toBe("text");
    sim.stop();
  });
  test("LPKF SMCU4 (provisional): ack telegrams, vacuum on OUT_3, NAK on bad CRC", async () => {
    const sim = createSimulator({ preset: "lpkf-s63" });
    const { transport, session } = sim.connect("lpkf");
    let text = "";
    transport.onData((c) => (text += dec.decode(c)));
    await transport.write(encodeSmcu4({ f1: 1, f2: 0, flags: 0, payload: "IN;!KA30000;!WR 403,1;OS;" }));
    await tick();
    const reply = decodeSmcu4(text.split("\r")[0]!);
    expect("error" in reply).toBe(false);
    if (!("error" in reply)) {
      expect(reply.flags).toBe(0x02);
      expect(reply.f2).toBe(1);
      expect(reply.payload).toMatch(/^OS\d+;$/);
    }
    expect(sim.machine.outputs.vacuum).toBe(true);
    expect((session as LpkfSession).portValue(403)).toBe(1);
    const bad = encodeSmcu4({ f1: 2, f2: 1, flags: 0, payload: "PA 1000,1000;" }).replace(/^#./, "#0");
    text = "";
    await transport.write(bad);
    await tick();
    expect(session.stats.badCrc).toBe(1);
    expect(text).toContain("E-2;");
    sim.stop();
  });
});

describe("TCP server", () => {
  test("serves the text protocol on an ephemeral port", async () => {
    const sim = createSimulator({ preset: "carvera-c1" });
    const srv = serveTcp(sim, { port: 0, protocol: "text" });
    let text = "";
    const sock = await Bun.connect({
      hostname: "127.0.0.1",
      port: srv.port,
      socket: { data: (_s, d) => void (text += dec.decode(d)) },
    });
    sock.write("version\nG0 X1\n");
    for (let i = 0; i < 50 && !text.includes("ok"); i++) await tick(10);
    expect(text).toContain("version = ");
    expect(text).toContain("ok");
    sock.end();
    srv.stop();
    sim.stop();
  });
});
