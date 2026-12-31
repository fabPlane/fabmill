import { expect, test } from "bun:test";
import { createVirtualPair } from "@fab-mill/core";
import { createSimulator, LpkfSession } from "@fab-mill/simulator";
import { GcodeTranslator, LpkfDriver, provisionalSmcu2Dialect } from "../src";

const travel = {
  x: { min: 0, max: 229 },
  y: { min: 0, max: 305 },
  z: { min: -35, max: 0 },
};

test("clockwise arc in the lower-left quadrant stays inside travel", () => {
  const start = { x: 10 + 5 * Math.cos(225 * Math.PI / 180), y: 4 + 5 * Math.sin(225 * Math.PI / 180), z: 0 };
  const endX = 10 + 5 * Math.cos(215 * Math.PI / 180);
  const endY = 4 + 5 * Math.sin(215 * Math.PI / 180);
  const tr = new GcodeTranslator({
    dialect: new LpkfDriver(createVirtualPair()[0], { model: "S63" }).dialect,
    travel,
    stepsPerMm: 1000,
    origin: { x: 0, y: 0, z: 0 },
    pos: start,
  });
  const steps = tr.translate("G2 X" + endX.toFixed(4) + " Y" + endY.toFixed(4) + " I" + (10 - start.x).toFixed(4) + " J" + (4 - start.y).toFixed(4));
  expect(steps.some((s) => s.kind === "cmd" && s.command.startsWith("AA"))).toBe(true);
});

test("default SMCU4 dialect is numbered smcu4", () => {
  const driver = new LpkfDriver(createVirtualPair()[0], { model: "S64" });
  expect(driver.dialect.name).toBe("smcu4");
  expect(driver.dialect.mode).toBe("numbered");
});

test("selected model drives the Z envelope", async () => {
  for (const [model, z] of [["S63", 35], ["S64", 26], ["S104", 26]] as const) {
    const sim = createSimulator({ preset: "lpkf-" + model.toLowerCase() });
    const { transport } = sim.connect("lpkf");
    const driver = new LpkfDriver(transport, { model, pollIntervalMs: 0 });
    try {
      const info = await driver.connect();
      expect(info.capabilities.travel.z.min).toBe(-z);
      await expect(driver.runProgram(["G0 Z-" + (z + 1)])).rejects.toThrow(/soft limit/);
    } finally {
      await driver.disconnect();
      sim.stop();
    }
  }
});

test("ASCII timeout requires a reconnect before the next reply is accepted", async () => {
  const [host, peer] = createVirtualPair();
  const { Smcu4Link } = await import("../src");
  const link = new Smcu4Link(host, provisionalSmcu2Dialect, 30);
  link.start();
  try {
    await expect(link.request("!ON0")).rejects.toThrow(/no ack/);
    await peer.write(new TextEncoder().encode("111\r"));
    await expect(link.request("!ON1")).rejects.toThrow(/reconnect/);
  } finally {
    link.stop();
    await host.close();
    await peer.close();
  }
});

test("unrecognised machine event stops a running job", async () => {
  const sim = createSimulator({ preset: "lpkf-s63" });
  const { transport, session } = sim.connect("lpkf");
  if (!(session instanceof LpkfSession)) throw new Error("wrong session");
  const driver = new LpkfDriver(transport, { model: "S63", pollIntervalMs: 0 });
  try {
    await driver.connect();
    await driver.home();
    const lines = ["G90", "G0 Z0"];
    for (let i = 0; i < 200; i++) lines.push("G1 X" + (i % 2 === 0 ? 40 : 0) + " Y10 F3000");
    const run = driver.runProgram(lines);
    await Bun.sleep(30);
    session.emitEvent(7);
    const result = await run;
    expect(result.ok).toBe(false);
    expect(result.errors.join(" ")).toMatch(/machine event/);
  } finally {
    await driver.disconnect();
    sim.stop();
  }
});
