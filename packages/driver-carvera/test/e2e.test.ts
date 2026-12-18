import { describe, expect, test } from "bun:test";
import type { DriverEvent, Job } from "@fab-mill/protocol";
import { ToolError } from "@fab-mill/core";
import { createSimulator, type CarveraSession } from "@fab-mill/simulator";
import { CarveraDriver, carveraDriver } from "../src/index";

/** C1 preset: board top is at machine Z -118.4 (bed -120 + 1.6 mm FR4); stock starts at (80, 60). */
const ORIGIN = "G10 L2 P1 X100 Y80 Z-118.4";

const PROGRAM = [
  "(small mixed job)",
  "G21 G90 G94 G17",
  ORIGIN,
  "M801 ; vacuum on",
  "G0 Z10",
  "M6 T2",
  "G43 H2",
  "M3 S12000",
  "",
  "G0 X5 Y5",
  "G0 Z1",
  "G1 Z-0.5 F100",
  "G0 Z1",
  "G0 X15 Y5",
  "G1 Z-0.5 F100",
  "G0 Z1",
  "G1 X20 Y20 F300",
  "M5",
  "M802",
  "G0 X3 Y4 Z10",
];

async function setup(protocol: "makera" | "text") {
  const sim = createSimulator({ preset: "carvera-c1" });
  const { transport, session } = sim.connect(protocol);
  const driver = carveraDriver.create(transport, { pollIntervalMs: 50 }) as CarveraDriver;
  return { sim, transport, session: session as CarveraSession, driver };
}

for (const protocol of ["makera", "text"] as const) {
  describe(`end to end against the simulator (${protocol})`, () => {
    test("connect, home, run a job", async () => {
      const { sim, session, driver } = await setup(protocol);
      try {
        const info = await driver.connect();
        expect(driver.wireMode).toBe(protocol);
        expect(info.protocol).toBe(protocol);
        expect(info.firmware).toContain("sim");
        expect(info.capabilities.hasAtc).toBe(true);
        expect(info.capabilities.travel).toEqual({ x: { min: 0, max: 340 }, y: { min: 0, max: 240 }, z: { min: -130, max: 0 } });

        await driver.home();
        expect(sim.machine.homed).toBe(true);

        let vacuumSeen = false;
        const result = await driver.runProgram(PROGRAM, {
          onProgress: () => {
            vacuumSeen ||= sim.machine.outputs.vacuum;
          },
        });
        expect(result.errors).toEqual([]);
        expect(result.ok).toBe(true);
        expect(result.linesSent).toBe(result.linesTotal);
        expect(result.linesTotal).toBe(PROGRAM.filter((l) => l.replace(/\(.*\)|;.*/g, "").trim()).length);
        expect(vacuumSeen).toBe(true);
        expect(sim.machine.outputs.vacuum).toBe(false);
        expect(sim.machine.currentTool).toBe(2);
        expect(sim.machine.recorder.drillHits.length).toBe(2);
        expect(sim.machine.recorder.errors()).toEqual([]);

        const st = await driver.status();
        expect(st.state).toBe("idle");
        expect(st.wpos.x).toBeCloseTo(3, 3);
        expect(st.wpos.y).toBeCloseTo(4, 3);
        expect(st.wpos.z).toBeCloseTo(10, 3);
        expect(session.stats.badCrc).toBe(0);
        expect(session.stats.badFrames).toBe(0);
      } finally {
        await driver.disconnect();
        sim.stop();
      }
    });

    test("runJob (drill job via jobToGcode) and outputs", async () => {
      const { sim, session, driver } = await setup(protocol);
      try {
        await driver.connect();
        await driver.home();
        const job: Job = {
          name: "drill",
          units: "mm",
          safeZ: 2,
          clearanceZ: 10,
          tools: [{ number: 4, kind: "drill", diameter: 0.8, rpm: 10000, plungeMmMin: 120 }],
          operations: [
            { kind: "gcode", lines: [ORIGIN] },
            { kind: "drill", tool: 4, depth: -0.6, holes: [{ x: 10, y: 10 }, { x: 20, y: 10 }, { x: 30, y: 12.5 }] },
          ],
        };
        const result = await driver.runJob(job);
        expect(result.ok).toBe(true);
        expect(sim.machine.recorder.drillHits.length).toBe(3);
        expect(sim.machine.recorder.drillHits.every((h) => h.tool === 4)).toBe(true);
        await driver.setOutput("light", true);
        await driver.spindle(8000);
        await driver.waitForIdle();
        expect(sim.machine.outputs.light).toBe(true);
        expect(sim.machine.spindleRpm).toBeCloseTo(8000, 0);
        await driver.spindle(0);
        await driver.waitForIdle();
        expect((await driver.status()).spindleRpm).toBe(0);
        expect(session.stats.badCrc).toBe(0);
      } finally {
        await driver.disconnect();
        sim.stop();
      }
    });

    test("soft-limit violation is rejected before anything is sent", async () => {
      const { sim, transport, driver } = await setup(protocol);
      try {
        await driver.connect();
        await driver.home();
        driver.stopPoll();
        const before = transport.bytesWritten();
        const err = await driver.runProgram(["G90", "G0 X10 Y10", "G0 X500"]).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(ToolError);
        expect((err as ToolError).code).toBe("precondition");
        expect(transport.bytesWritten()).toBe(before);
        await expect(driver.jog({ x: 50, feed: 500 })).rejects.toThrow(/soft limit/);
        expect(transport.bytesWritten()).toBeGreaterThan(before); // only the status query
      } finally {
        await driver.disconnect();
        sim.stop();
      }
    });

    test("AbortSignal stops a running job", async () => {
      const { sim, driver } = await setup(protocol);
      try {
        await driver.connect();
        await driver.home();
        const lines = ["G90", "G10 L2 P1 X100 Y80 Z-100", "G0 Z5"];
        for (let i = 0; i < 200; i++) lines.push(`G1 X${i % 2 === 0 ? 100 : 0} Y${(i % 50) * 2} F2000`);
        const ac = new AbortController();
        const result = await driver.runProgram(lines, {
          signal: ac.signal,
          onProgress: (p) => {
            if (p.linesSent === 8) ac.abort();
          },
        });
        expect(result.cancelled).toBe(true);
        expect(result.ok).toBe(false);
        expect(result.linesSent).toBeLessThan(result.linesTotal);
        expect(result.linesSent).toBeGreaterThanOrEqual(8);
        // The machine was halted mid-motion: unlock it and it accepts commands again.
        await driver.unlock();
        const st = await driver.status();
        expect(["idle", "alarm"]).toContain(st.state);
        expect(sim.machine.recorder.linesProcessed).toBeLessThan(lines.length);
      } finally {
        await driver.disconnect();
        sim.stop();
      }
    });

    test("alarms surface as events and fail the job; dangerous commands refused", async () => {
      const { sim, driver } = await setup(protocol);
      try {
        await driver.connect();
        await driver.home();
        const events: DriverEvent[] = [];
        driver.onEvent((e) => events.push(e));
        const r = await driver.runProgram(["M6 T99", "G0 X1"], { skipLimitCheck: true });
        expect(r.ok).toBe(false);
        expect(r.linesSent).toBe(0);
        expect(r.errors[0]).toMatch(/ALARM/);
        expect(events.some((e) => e.type === "alarm")).toBe(true);
        await driver.unlock();
        await expect(driver.sendCommand("M498.2")).rejects.toThrow(/refused/);
        await expect(driver.sendCommand("config-default")).rejects.toThrow(/refused/);
        expect((await driver.sendCommand("version"))[0]).toMatch(/^version = /);
      } finally {
        await driver.disconnect();
        sim.stop();
      }
    });
  });
}
