/** Programs that take real time: lines wait in the controller's buffer much longer than the command timeout. */
import { describe, expect, test } from "bun:test";
import { createSimulator } from "@fab-mill/simulator";
import { GrblDriver, grblDriver } from "../src";

const TIMEOUT = 150;

async function setup() {
  const sim = createSimulator({ preset: "fabmill-v1", timeScale: 20, maxStepMs: 2000 });
  const { transport } = sim.connect("grblhal");
  const driver = grblDriver.create(transport, { pollIntervalMs: 20, commandTimeoutMs: TIMEOUT }) as GrblDriver;
  await driver.connect();
  await driver.home();
  return { sim, transport, driver };
}

/** About 1 s of real time in each long cut at 20x. */
const program = ["G21 G90", "G53 G0 X20 Y20", "G1 X30 F1000", "G1 X130 F300", "G1 X30 F300", ...Array.from({ length: 150 }, (_, i) => `G1 X${31 + (i % 2)} F1000`)];

describe("driver-grbl with a machine that takes its time", () => {
  test("lines queued behind a long cut do not time out", async () => {
    const { sim, driver } = await setup();
    const r = await driver.runProgram(program, { skipLimitCheck: true });
    expect(r.errors).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.durationMs).toBeGreaterThan(TIMEOUT * 3);
    await driver.disconnect();
    sim.stop();
  }, 20_000);

  test("a job may stay paused longer than the command timeout", async () => {
    const { sim, driver } = await setup();
    const run = driver.runProgram(program, { skipLimitCheck: true });
    await Bun.sleep(200);
    await driver.feedHold();
    await Bun.sleep(TIMEOUT * 5);
    expect(driver.lastKnownStatus().state).toBe("hold");
    await driver.resume();
    const r = await run;
    expect(r.errors).toEqual([]);
    expect(r.ok).toBe(true);
    await driver.disconnect();
    sim.stop();
  }, 20_000);

  test("a controller that goes silent still fails the job, with one error", async () => {
    const { sim, transport, driver } = await setup();
    const run = driver.runProgram(program, { skipLimitCheck: true });
    await Bun.sleep(200);
    transport.write = async () => {}; // nothing reaches it any more
    sim.stop(); // and it says nothing more
    const r = await run;
    expect(r.ok).toBe(false);
    expect(r.cancelled).toBe(false);
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0]).toContain("timeout waiting for");
    await driver.disconnect();
  }, 20_000);
});
