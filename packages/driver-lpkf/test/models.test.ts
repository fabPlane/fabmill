import { expect, test } from "bun:test";
import { createSimulator, LpkfSession } from "@fab-mill/simulator";
import { LPKF_MODELS, LpkfDriver, LpkfSmcu2Driver, createSmcu4ObservedDialect } from "../src";

for (const [model, z, rpm, slots, id, vacuum, camera] of [
  ["S62", 35, 62000, 10, null, "optional", "optional"],
  ["S63", 35, 60000, 15, 2, "optional", true],
  ["S64", 26, 60000, 20, 2, true, true],
  ["S103", 35, 100000, 15, 1, true, true],
  ["S104", 26, 100000, 20, 8, true, true],
] as const) {
  test(`${model} profile, limits, isolation arc and drilling`, async () => {
    const controller = id === null ? "SMCU2" : "SMCU4";
    const protocol = "lpkf-" + controller.toLowerCase();
    expect(LPKF_MODELS[model]).toMatchObject({
      controller, protocol, travel: { x: 229, y: 305, z }, maxRpm: rpm, toolSlots: slots,
      rv21DeviceId: id, vacuumTable: vacuum, camera,
    });
    const sim = createSimulator({ preset: "lpkf-" + model.toLowerCase(), heartbeatMs: 5, maxStepMs: 5000 });
    const { transport, session } = sim.connect("lpkf");
    if (!(session instanceof LpkfSession)) throw new Error("wrong session");
    const driver = id === null ? new LpkfSmcu2Driver(transport)
      : new LpkfDriver(transport, { dialect: createSmcu4ObservedDialect(model), keepAliveMs: 1 });
    try {
      const info = await driver.connect();
      expect(info.protocol).toBe(protocol);
      expect(info.capabilities.toolSlots).toBe(slots);
      expect(info.capabilities.spindle.maxRpm).toBe(rpm);
      const before = transport.bytesWritten();
      await expect(driver.spindle(rpm + 1)).rejects.toThrow(/RPM/);
      await expect(driver.toolChange(slots + 1)).rejects.toThrow(/slot/);
      await expect(driver.runProgram(["G0 X1", "M6 T0"])).rejects.toThrow(/slot/);
      await expect(driver.runProgram([`M3 S${rpm + 1000}`])).rejects.toThrow(/RPM/);
      for (const axis of ["X230", "Y306", `Z-${z + 1}`])
        await expect(driver.runProgram(["G0 " + axis])).rejects.toThrow(/soft limit/);
      await expect(driver.runProgram(["G91 G0 X-1"])).rejects.toThrow(/soft limit/);
      await expect(driver.runProgram(["G0 X1 Y1", "G2 I-2 J0"])).rejects.toThrow(/soft limit/);
      await expect(driver.runProgram(["G0 X1 Y1", "G2 X1 Y5 R2"])).rejects.toThrow(/soft limit/);
      expect(transport.bytesWritten()).toBe(before);

      await driver.home();
      await driver.toolChange(slots);
      expect(sim.machine.currentTool).toBe(slots);
      const p = sim.machine.preset;
      const top = p.bedZ + p.stock.thickness;
      const origin = (n: number) => `G10 L2 P1 X${p.workOrigin.x} Y${p.workOrigin.y} Z${(top + p.tools[n - 1]!.lengthOffset).toFixed(3)}`;
      const job = [
        "G21 G90 G17", "M8", "M6 T1", origin(1), `M3 S${rpm}`, "G0 Z2", "G0 X2 Y2",
        "G1 Z-0.1 F60", "G1 X8 F300", "G3 X8 Y6 I0 J2", "G1 X2", "G0 Z2", "M5",
        "M6 T2", origin(2), "M3 S20000", "G0 Z2", "G0 X4 Y4", "G1 Z-1.8 F90", "G0 Z2", "M5", "M9",
      ];
      const result = await driver.runProgram(job);
      expect(result.errors).toEqual([]);
      expect(result.ok).toBe(true);
      expect(result.linesSent).toBe(job.length);
      const trace = sim.machine.recorder;
      expect(trace.errors()).toEqual([]);
      expect(trace.drillHits.length).toBe(1);
      expect(trace.segments.some(s => s.cutting && s.tool === 1)).toBe(true);
      expect(trace.segments.every(({ b }) => b.x >= 0 && b.x <= 229 && b.y >= 0 && b.y <= 305 &&
        b.z >= -z && b.z <= 0)).toBe(true);
      const status = await driver.status();
      expect(status.wpos.z).toBeCloseTo(2, 3);
      expect(status.outputs?.vacuum).toBe(false);
      expect(session.keepAlives).toBe(0);
      if (id === null) {
        expect(session.received).toHaveLength(0);
        expect(await driver.sendCommand("OI")).toEqual(["S62"]);
      } else {
        expect(session.received.slice(0, 2).map(t => [t.flags, t.f1])).toEqual([[4, 0], [16, 6]]);
        const frames = session.received.filter(t => !t.flags);
        expect(frames.every((t, i) => t.f1 === i % 10 && /^[0-9A-F]{2}[^;\s]+;$/.test(t.payload))).toBe(true);
        const commands = frames.map(t => t.payload.slice(2));
        expect(commands.slice(0, 2)).toEqual(["OS;", "!RV21;"]);
        expect(commands).toEqual(expect.arrayContaining(["!ON0;", "!ON1;", "!ON2;", "!WR0,8,8;", "!WR0,0,8;", `!RM${rpm / 1000};`, "!RM0;"]));
        expect(commands.some(c => /^(IN|!KA|!ZP)/.test(c))).toBe(false);
        expect(commands.join("")).toMatch(/!SR[^;]+;!ZA\d+,2;!CM1,2;!VZ\d+,2;PD;/);
        expect(commands.filter(c => c.startsWith("AA"))).toHaveLength(1);
        expect(driver.link.lastHeartbeatAt).toBeGreaterThan(0);
      }
    } finally {
      await driver.disconnect();
      sim.stop();
    }
    if (id !== null) expect(session.received.slice(-2).map(t => t.flags)).toEqual([32, 4]);
  });
}

test("wrong RV21 device ID stops connection before motion", async () => {
  const sim = createSimulator({ preset: "lpkf-s103" });
  const { transport } = sim.connect("lpkf");
  const driver = new LpkfDriver(transport, { dialect: createSmcu4ObservedDialect("S104") });
  try {
    await expect(driver.connect()).rejects.toThrow(/RV21 device ID mismatch/);
    await expect(driver.home()).rejects.toThrow(/not connected/);
  } finally {
    await driver.disconnect();
    sim.stop();
  }
});
