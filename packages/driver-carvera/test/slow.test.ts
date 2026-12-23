import { expect, test } from "bun:test";
import { createSimulator } from "@fab-mill/simulator";
import { CarveraDriver, carveraDriver } from "../src/index";

test("a job may stay paused longer than the command timeout", async () => {
  const TIMEOUT = 200;
  const sim = createSimulator({ preset: "carvera-c1", timeScale: 20, maxStepMs: 2000 });
  const { transport } = sim.connect("makera");
  const driver = carveraDriver.create(transport, { pollIntervalMs: 20, commandTimeoutMs: TIMEOUT }) as CarveraDriver;
  await driver.connect();
  await driver.home();
  const lines = ["G21 G90", "G53 G0 X20 Y20", "G1 X30 F1000", ...Array.from({ length: 80 }, (_, i) => `G1 X${i % 2 ? 30 : 60} F1000`)];
  const run = driver.runProgram(lines, { skipLimitCheck: true });
  await Bun.sleep(200);
  await driver.feedHold();
  await Bun.sleep(TIMEOUT * 5);
  expect((await driver.status()).state).toBe("hold");
  await driver.resume();
  const r = await run;
  expect(r.errors).toEqual([]);
  expect(r.ok).toBe(true);
  await driver.disconnect();
  sim.stop();
}, 40_000);
