import { describe, expect, test } from "bun:test";
import { z } from "zod/v4";
import {
  analyzeProgram,
  assertHardwareAllowed,
  assertProgramWithinLimits,
  crc16Xmodem,
  crc32IsoHdlc,
  createVirtualPair,
  defineTool,
  DriverRegistry,
  EventBus,
  fmt,
  JobRunner,
  jobToGcode,
  LineSplitter,
  mmToSteps,
  parseGcodeLine,
  toMm,
  ToolError,
  ToolRegistry,
} from "../src";
import { JobSchema, type Travel } from "@fab-mill/protocol";

const travel: Travel = { x: { min: 0, max: 300 }, y: { min: 0, max: 200 }, z: { min: -80, max: 0 } };

describe("crc", () => {
  test("CRC-32/ISO-HDLC check value", () => {
    expect(crc32IsoHdlc("123456789")).toBe(0xcbf43926);
  });
  test("CRC-16/XMODEM check value", () => {
    expect(crc16Xmodem("123456789")).toBe(0x31c3);
  });
  test("CRC-16/XMODEM matches the Makera report vectors", () => {
    // The report prints "86 68 00 04 A1 3F 33 35 55 AA" for the "?" request. Recomputing gives
    // 0x3533, i.e. the report's CRC bytes are swapped; the frame is 86 68 00 04 A1 3F 35 33 55 AA.
    // (Its second vector, "version" → CC A0, is correct, confirming big-endian CRC on the wire.)
    expect(crc16Xmodem(new Uint8Array([0x00, 0x04, 0xa1, 0x3f]))).toBe(0x3533);
    // "version": LEN 0x000A, type A2
    const payload = new TextEncoder().encode("version");
    const body = new Uint8Array([0x00, 0x0a, 0xa2, ...payload]);
    expect(crc16Xmodem(body)).toBe(0xcca0);
  });
});

describe("units", () => {
  test("conversions", () => {
    expect(toMm(1, "inch")).toBe(25.4);
    expect(mmToSteps(1.0005, 2000)).toBe(2001);
    expect(fmt(1.5)).toBe("1.5");
    expect(fmt(-0.00001)).toBe("0");
    expect(fmt(2)).toBe("2");
  });
});

describe("gcode analysis", () => {
  test("parses words and comments", () => {
    const l = parseGcodeLine("G38.2 Z-5 F60 (probe) ; tail");
    expect(l.words.map((w) => w.letter)).toEqual(["G", "Z", "F"]);
    expect(l.words[0]!.text).toBe("38.2");
    expect(l.comments).toEqual(["probe", "tail"]);
    expect(parseGcodeLine("$H").system).toBe("$H");
  });
  test("bounds include work offset, incremental and inch moves", () => {
    const b = analyzeProgram(["G21 G90", "G10 L2 P1 X10 Y20 Z-50", "G0 X5 Y5", "G91 G1 X10", "G20 G90 G0 X1"], {
      start: { x: 0, y: 0, z: 0 },
    });
    expect(b.machine.x).toEqual({ min: 15, max: 35.4 });
    expect(b.machine.y!.max).toBe(25);
  });
  test("soft-limit violation throws before sending", () => {
    expect(() => assertProgramWithinLimits(["G0 X500"], travel)).toThrow(/soft limit/);
    expect(() => assertProgramWithinLimits(["G0 X50 Y50"], travel)).not.toThrow();
  });
});

describe("virtual transport", () => {
  test("pair delivers bytes both ways", async () => {
    const [a, b] = createVirtualPair();
    const got: string[] = [];
    b.onData((c) => got.push(new TextDecoder().decode(c)));
    await a.write("hello\n");
    await Promise.resolve();
    expect(got).toEqual(["hello\n"]);
    expect(a.bytesWritten()).toBe(6);
    expect(() => assertHardwareAllowed(a, false)).not.toThrow();
  });
  test("line splitter", () => {
    const s = new LineSplitter();
    expect(s.push("ok\r\nerr")).toEqual(["ok"]);
    expect(s.push("or:1\n")).toEqual(["error:1"]);
  });
});

describe("tools / registry", () => {
  test("defineTool validates names and input", async () => {
    expect(() =>
      defineTool({
        name: "bad.name",
        toolset: "x",
        description: "",
        inputSchema: {},
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
        localOnly: false,
        handler: () => 1,
      }),
    ).toThrow();
    const reg = new ToolRegistry({ factor: 2 });
    reg.register(
      defineTool({
        name: "double_it",
        toolset: "math",
        description: "doubles",
        inputSchema: { n: z.number() },
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
        localOnly: true,
        handler: (input, s: { factor: number }) => input.n * s.factor,
      }),
    );
    expect(await reg.call("double_it", { n: 4 })).toBe(8);
    await expect(reg.call("double_it", { n: "x" })).rejects.toBeInstanceOf(ToolError);
    await expect(reg.call("double_it", { n: 1 }, { remote: true })).rejects.toThrow(/localOnly/);
    expect(reg.describe()[0]!.inputSchema).toHaveProperty("properties");
  });
  test("driver registry rejects unknown ids", () => {
    const r = new DriverRegistry();
    expect(() => r.get("nope")).toThrow(ToolError);
  });
});

describe("JobRunner", () => {
  test("runs, reports progress and cancels via AbortSignal", async () => {
    const runner = new JobRunner({ machine: 1 });
    const a = runner.start("machine", "a", async (ctx) => {
      ctx.progress(0.5, "half");
      return 42;
    });
    expect(await a.done).toBe(42);
    const b = runner.start("machine", "b", (ctx) =>
      new Promise((_res, rej) => ctx.signal.addEventListener("abort", () => rej(new Error("stop")))),
    );
    await Promise.resolve();
    runner.cancel(b.id);
    await expect(b.done).rejects.toThrow();
    expect(runner.get(b.id)!.phase).toBe("cancelled");
  });
});

describe("EventBus", () => {
  test("coalesces status topics and keeps structural events", async () => {
    const bus = new EventBus<{ type: string; n: number }>({ coalesce: { topics: ["status"], windowMs: 5 } });
    const seen: number[] = [];
    bus.subscribe((e) => seen.push(e.event.n));
    for (let i = 0; i < 5; i++) bus.publish({ type: "status", n: i });
    bus.publish({ type: "alarm", n: 99 });
    await new Promise((r) => setTimeout(r, 15));
    expect(seen).toEqual([99, 4]);
    expect(bus.since(0).length).toBe(2);
  });
});

describe("jobToGcode", () => {
  test("renders drills with tool change", () => {
    const job = JobSchema.parse({
      name: "d",
      tools: [{ number: 2, kind: "drill", diameter: 0.8, rpm: 20000 }],
      operations: [{ kind: "drill", tool: 2, depth: -1.8, holes: [{ x: 1, y: 1 }] }],
    });
    const g = jobToGcode(job, { dialect: "grbl" });
    expect(g).toContain("M6 T2");
    expect(g).toContain("G1 Z-1.8 F100");
    expect(g.at(-1)).toBe("M30");
  });
});
