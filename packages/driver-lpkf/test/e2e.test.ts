import { describe, expect, test } from "bun:test";
import { ToolError } from "@fab-mill/core";
import { createSimulator, type LpkfSession } from "@fab-mill/simulator";
import { LpkfDriver, encodeTelegram, lpkfDriver, provisionalSmcu4Dialect } from "../src/index";

/** lpkf-s63 preset: board top at machine Z -28.4; T4 (0.8 mm drill) is 3.105 mm longer than the reference tool. */
const ORIGIN = "G10 L2 P1 X50 Y80 Z-25.295";

const JOB = [
  "(drill + mill, vacuum on/off)",
  "G21 G90 G17 G94",
  ORIGIN,
  "M801",
  "G0 Z5",
  "M6 T4",
  "G43 H4",
  "M3 S30000",
  "G0 X5 Y5",
  "G1 Z-0.4 F60",
  "G0 Z1",
  "G0 X10 Y5",
  "G1 Z-0.4 F60",
  "G0 Z1",
  "G0 X15 Y15",
  "G1 Z-0.4",
  "G0 Z1",
  "G0 X0 Y0",
  "G1 Z-0.1 F60",
  "G1 X20 Y0 F300",
  "G3 X20 Y10 I0 J5",
  "G1 X0 Y10",
  "G1 X0 Y0",
  "G0 Z5",
  "M5",
  "M802",
  "G0 X3 Y4 Z5",
];

function setup(opts: Record<string, number> = {}) {
  const sim = createSimulator({ preset: "lpkf-s63" });
  const { transport, session } = sim.connect("lpkf");
  const driver = lpkfDriver.create(transport, { pollIntervalMs: 0, dialect: provisionalSmcu4Dialect, ...opts }) as LpkfDriver;
  return { sim, transport, session: session as LpkfSession, driver };
}

describe("driver-lpkf end to end (provisional SMCU4 dialect)", () => {
  test("drill + mill job with vacuum via OUT_3", async () => {
    const { sim, session, driver } = setup({ keepAliveMs: 30 });
    try {
      const info = await driver.connect();
      expect(info.protocol).toBe("lpkf-smcu4");
      expect(info.capabilities.flags).toContain("provisional-dialect");
      await driver.home();
      expect(sim.machine.homed).toBe(true);

      let vacuumOn = false;
      let port403 = 0;
      const result = await driver.runProgram(JOB, {
        onProgress: () => {
          vacuumOn ||= sim.machine.outputs.vacuum;
          port403 = Math.max(port403, session.portValue(403));
        },
      });
      expect(result.errors).toEqual([]);
      expect(result.ok).toBe(true);
      expect(result.linesSent).toBe(JOB.length);

      expect(session.received.length).toBeGreaterThan(0);
      expect(session.stats.badCrc).toBe(0);
      expect(session.stats.badFrames).toBe(0);
      expect(session.received.some((t) => t.payload.includes("!WR 403,1"))).toBe(true);
      expect(session.received.every((t) => t.payload.length <= 255)).toBe(true);
      expect(port403).toBe(1);
      expect(vacuumOn).toBe(true);
      expect(session.portValue(403)).toBe(0);
      expect(sim.machine.outputs.vacuum).toBe(false);

      // 3 drilled holes; the sideways mill pass with the drill bit is recorded as a slot, not a hole
      expect(sim.machine.recorder.drillHits.length).toBe(3);
      expect(sim.machine.recorder.slotCuts.length).toBe(1);
      expect(sim.machine.recorder.segments.some((s) => s.cutting && s.category === "cut")).toBe(true);
      expect(sim.machine.recorder.errors()).toEqual([]);
      expect(sim.machine.currentTool).toBe(4);

      const st = await driver.status();
      expect(st.state).toBe("idle");
      expect(st.wpos.x).toBeCloseTo(3, 2);
      expect(st.wpos.y).toBeCloseTo(4, 2);
      expect(st.wpos.z).toBeCloseTo(5, 2);

      await Bun.sleep(80);
      expect(session.keepAlives).toBeGreaterThanOrEqual(2); // handshake + timer
    } finally {
      await driver.disconnect();
      sim.stop();
    }
  });

  test("runJob, outputs and spindle", async () => {
    const { sim, driver } = setup();
    try {
      await driver.connect();
      await driver.home();
      const r = await driver.runJob({
        name: "drill",
        units: "mm",
        safeZ: 2,
        clearanceZ: 5,
        tools: [{ number: 4, kind: "drill", diameter: 0.8, rpm: 30000, plungeMmMin: 60 }],
        operations: [
          { kind: "gcode", lines: [ORIGIN] },
          { kind: "drill", tool: 4, depth: -0.5, holes: [{ x: 20, y: 20 }, { x: 25, y: 20 }] },
        ],
      });
      expect(r.errors).toEqual([]);
      expect(sim.machine.recorder.drillHits.length).toBe(2);
      await driver.setOutput("vacuum", true);
      await driver.waitForIdle();
      expect(sim.machine.outputs.vacuum).toBe(true);
      expect((await driver.status()).outputs?.vacuum).toBe(true);
      await expect(driver.setOutput("air", true)).rejects.toThrow(/no "air"/);
    } finally {
      await driver.disconnect();
      sim.stop();
    }
  });

  test("corrupted telegram: simulator NAKs and the driver surfaces an error", async () => {
    const { sim, session, driver } = setup();
    try {
      await driver.connect();
      const good = encodeTelegram({ f1: 5, f2: 0, flags: 0, payload: "OS;" });
      const bad = good.replace("OS;", "OT;");
      const err = await driver.link.sendRaw(bad, 5, "OS;").catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ToolError);
      expect((err as ToolError).details).toEqual({ lpkfError: -2 });
      expect(session.stats.badCrc).toBe(1);
      // link still usable afterwards
      expect((await driver.status()).state).toBe("idle");
    } finally {
      await driver.disconnect();
      sim.stop();
    }
  });

  test("pre-flight rejections send nothing", async () => {
    const { sim, transport, driver } = setup();
    try {
      await driver.connect();
      const before = transport.bytesWritten();
      const e1 = await driver.runProgram(["G0 X500"]).catch((e: unknown) => e);
      expect((e1 as ToolError).code).toBe("precondition");
      const e2 = await driver.runProgram(["G0 X1", "G38.2 Z-5 F60"]).catch((e: unknown) => e);
      expect((e2 as ToolError).code).toBe("unavailable");
      expect(transport.bytesWritten()).toBe(before);
    } finally {
      await driver.disconnect();
      sim.stop();
    }
  });

  test("AbortSignal stops a running job", async () => {
    const { sim, driver } = setup();
    try {
      await driver.connect();
      await driver.home();
      const lines = ["G90", "G10 L2 P1 X20 Y20 Z-10", "G0 Z5"];
      for (let i = 0; i < 400; i++) lines.push(`G1 X${i % 2 === 0 ? 150 : 0} Y${(i % 50) * 2} F3000`);
      const ac = new AbortController();
      const r = await driver.runProgram(lines, {
        signal: ac.signal,
        onProgress: (p) => {
          if (p.linesSent > 20) ac.abort();
        },
      });
      expect(r.cancelled).toBe(true);
      expect(r.linesSent).toBeLessThan(r.linesTotal);
    } finally {
      await driver.disconnect();
      sim.stop();
    }
  });
});
