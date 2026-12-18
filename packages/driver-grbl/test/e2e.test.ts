import { describe, expect, test } from "bun:test";
import { ToolError } from "@fab-mill/core";
import { createSimulator } from "@fab-mill/simulator";
import { JobSchema } from "@fab-mill/protocol";
import { GrblDriver, grblDriver } from "../src";

async function setup(opts: { flavor?: "grbl" | "grblhal"; streaming?: "char-counting" | "ping-pong"; rx?: number } = {}) {
  const sim = createSimulator({ preset: "fabmill-v1" });
  if (opts.rx) sim.machine.preset.rxBufferBytes = opts.rx;
  const { transport, session } = sim.connect(opts.flavor ?? "grblhal");
  const driver = grblDriver.create(transport, { pollIntervalMs: 0, ...(opts.streaming ? { streaming: opts.streaming } : {}) }) as GrblDriver;
  const info = await driver.connect();
  return { sim, session, transport, driver, info };
}

const drillJob = JobSchema.parse({
  name: "e2e drill + mill",
  tools: [
    { number: 1, kind: "vbit", diameter: 0.2, rpm: 24000, feedMmMin: 300, plungeMmMin: 60 },
    { number: 2, kind: "drill", diameter: 0.8, rpm: 20000, plungeMmMin: 120 },
  ],
  operations: [
    { kind: "gcode", lines: ["G10 L2 P1 X80 Y60 Z-68.4", "G54"] },
    { kind: "mill", tool: 1, purpose: "isolation", depth: -0.05, paths: [{ points: [{ x: 0, y: 0 }, { x: 20, y: 0 }, { x: 20, y: 10 }, { x: 0, y: 10 }], closed: true }] },
    { kind: "drill", tool: 2, depth: -1.8, holes: [{ x: 5, y: 5 }, { x: 10, y: 5 }, { x: 15, y: 5 }] },
  ],
});

describe("driver-grbl ↔ simulator", () => {
  test("connect reads banner, $I and $$ into capabilities", async () => {
    const { sim, driver, info } = await setup();
    expect(info.protocol).toBe("grblhal");
    expect(info.capabilities.travel.x).toEqual({ min: 0, max: 300 });
    expect(info.capabilities.travel.z).toEqual({ min: -80, max: 0 });
    expect(info.capabilities.hasAtc).toBe(true);
    expect(info.capabilities.spindle.maxRpm).toBe(60000);
    const st = await driver.status();
    expect(st.state).toBe("idle");
    await driver.disconnect();
    sim.stop();
  });

  test("job → driver → simulator: all moves and holes executed, final state matches", async () => {
    const { sim, session, driver } = await setup({ rx: 128 });
    await driver.home();
    const progress: number[] = [];
    const res = await driver.runJob(drillJob, { onProgress: (p) => progress.push(p.fraction) });
    expect(res.errors).toEqual([]);
    expect(res.ok).toBe(true);
    expect(res.linesSent).toBe(res.linesTotal);
    expect(progress.at(-1)).toBe(1);
    const m = sim.machine;
    expect(m.recorder.drillHits.length).toBe(3);
    expect(m.recorder.errors()).toEqual([]);
    expect(m.recorder.depth.get(1)!.cutLength).toBeCloseTo(60, 0);
    expect(m.currentTool).toBe(2);
    expect(m.recorder.toolChanges.map((t) => t.to)).toEqual([1, 2]);
    const st = await driver.status();
    expect(st.state).toBe("idle");
    expect(st.wpos.x).toBeCloseTo(15, 3);
    expect(st.wpos.y).toBeCloseTo(5, 3);
    expect(m.spindleTarget).toBe(0); // M5 does not wait for spin-down; the target is off
    expect(session.stats.rxOverflows).toBe(0); // character counting never overran the 128-byte buffer
    await driver.disconnect();
    sim.stop();
  });

  test("ping-pong streaming on classic Grbl works too", async () => {
    const { sim, driver } = await setup({ flavor: "grbl", streaming: "ping-pong" });
    expect(driver.info!.protocol).toBe("grbl");
    await driver.home();
    const res = await driver.runProgram(["G21 G90", "G0 X10 Y10", "G1 X20 F1000", "G0 Z-1"]);
    expect(res.ok).toBe(true);
    expect((await driver.status()).mpos).toEqual({ x: 20, y: 10, z: -1 });
    await driver.disconnect();
    sim.stop();
  });

  test("soft-limit violation is rejected before anything is sent", async () => {
    const { sim, transport, driver } = await setup();
    const before = transport.bytesWritten();
    const err = await driver.runProgram(["G0 X10", "G0 X500 Y10"]).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ToolError);
    expect((err as ToolError).code).toBe("precondition");
    expect((err as ToolError).message).toContain("soft limit");
    // Only the "?" status request went out — no G-code bytes.
    const sentAfter = transport.written.slice(-1).map((b) => new TextDecoder().decode(b));
    expect(transport.bytesWritten() - before).toBe(1);
    expect(sentAfter).toEqual(["?"]);
    expect(sim.machine.recorder.segments.length).toBe(0);
    await driver.disconnect();
    sim.stop();
  });

  test("AbortSignal stops a running job", async () => {
    const { sim, driver } = await setup();
    await driver.home();
    const lines = ["G21 G90 G1 F300"];
    for (let i = 0; i < 400; i++) lines.push(`G1 X${10 + (i % 2) * 50} Y${10 + i * 0.2}`);
    const ac = new AbortController();
    const res = await driver.runProgram(lines, {
      signal: ac.signal,
      onProgress: (p) => {
        if (p.linesSent > 40) ac.abort();
      },
    });
    expect(res.cancelled).toBe(true);
    expect(res.ok).toBe(false);
    expect(res.linesSent).toBeLessThan(lines.length);
    const st = await driver.status();
    expect(["idle", "alarm"]).toContain(st.state);
    expect(st.mpos.y).toBeLessThan(10 + 399 * 0.2);
    await driver.disconnect();
    sim.stop();
  });

  test("controller errors fail the job and stop streaming", async () => {
    const { sim, driver } = await setup();
    const res = await driver.runProgram(["G0 X1", "G1 X2", "G0 X3"], {}); // G1 without feed → error:22
    expect(res.ok).toBe(false);
    expect(res.errors.join(" ")).toContain("error:22");
    await driver.disconnect();
    sim.stop();
  });

  test("jog, work origin, spindle, outputs and tool change", async () => {
    const { sim, driver } = await setup();
    await driver.home();
    await driver.jog({ x: 50, y: 40, feed: 2000 });
    await driver.setWorkOrigin({ x: 0, y: 0 });
    let st = await driver.status();
    expect(st.wpos.x).toBeCloseTo(0, 6);
    expect(st.mpos.x).toBeCloseTo(50, 6);
    await expect(driver.jog({ x: -100, feed: 1000 })).rejects.toThrow(/soft limit/);
    await driver.toolChange(3);
    expect(sim.machine.currentTool).toBe(3);
    await driver.spindle(18000);
    await driver.setOutput("vacuum", true);
    st = await driver.waitForIdle();
    expect(sim.machine.outputs.vacuum).toBe(true);
    expect(sim.machine.spindleTarget).toBe(18000);
    await driver.spindle(0);
    await driver.setOutput("vacuum", false);
    await driver.waitForIdle();
    expect(sim.machine.outputs.vacuum).toBe(false);
    await expect(driver.setOutput("light", true)).rejects.toThrow(/no "light"/);
    await driver.disconnect();
    sim.stop();
  });
});
