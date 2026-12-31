import { expect, test } from "bun:test";
import { createVirtualPair } from "@fab-mill/core";
import { LpkfDriver, LpkfSmcu2Driver, decodeTelegram, encodeTelegram, type LpkfDriverOptions } from "../src";

/** Numbered controller driven by the test: `onMove` decides whether a PA completes. */
async function controller(onMove: (n: number) => "complete" | "stall" | `E${number};`, options: LpkfDriverOptions = {}, stopReply: "confirm" | "silent" | "ack-only" | "refuse" = "confirm") {
  const [host, peer] = createVirtualPair();
  const sent: string[] = [];
  const acks: number[] = [];
  let slot = 0;
  let moves = 0;
  let buf = "";
  const reply = (f2: number, flags: number, payload = "") => {
    const f1 = slot;
    slot = (slot + 1) % 10;
    void peer.write(encodeTelegram({ f1, f2, flags, payload }));
    return f1;
  };
  let stalled: (() => number) | null = null;
  peer.onData((chunk) => {
    buf += new TextDecoder().decode(chunk);
    for (let i; (i = buf.indexOf("\r")) >= 0; ) {
      const r = decodeTelegram(buf.slice(0, i));
      buf = buf.slice(i + 1);
      if (!r.ok) throw new Error("bad frame");
      const t = r.telegram;
      if (t.flags === 4) reply(0, 5);
      else if (t.flags === 16) reply(6, 2);
      else if (t.flags === 2) acks.push(t.f2);
      if (t.flags) continue;
      const id = t.payload.slice(0, 2);
      const command = t.payload.slice(2);
      sent.push(command);
      const stop = command === "!ST;";
      if (stop && stopReply === "silent") continue;
      reply(t.f1, 2);
      if (stop && stopReply === "ack-only") continue;
      if (stop && stopReply === "refuse") {
        reply(t.f1, 0, id + "E1;");
        continue;
      }
      const result = command === "OS;" ? "0;" : command === "!RV21;" ? "2;" : command.startsWith("!ON") ? "0;" : "E0;";
      const complete = (r = result) => reply(t.f1, 0, id + r);
      const move = command.startsWith("PA") ? onMove(++moves) : "complete";
      if (move === "stall") stalled = complete;
      else if (move === "complete") complete();
      else complete(move);
    }
  });
  const driver = new LpkfDriver(host, { model: "S63", pollIntervalMs: 0, ackTimeoutMs: 200, ...options });
  await driver.connect();
  return {
    driver, sent, acks,
    event: () => reply(0, 0x80, "E7;"),
    heartbeat: () => reply(0, 8),
    completeStalled: () => stalled!(),
    afterStop: () => sent.slice(sent.indexOf("!ST;")).filter((c) => !/^(OS|!ON)/.test(c)),
  };
}

const MOVES = ["M3 S30000", "G1 Z-1 F300", ...Array.from({ length: 60 }, (_, i) => `G1 X${i + 1} Y10`)];
const STOP = ["!ST;", "!CB;", "!RM0;"];
const until = async (ok: () => boolean) => {
  for (let i = 0; i < 200 && !ok(); i++) await Bun.sleep(5);
  expect(ok()).toBe(true);
};
const within = <T>(p: Promise<T>, ms = 1000) =>
  Promise.race([p, Bun.sleep(ms).then((): T => { throw new Error(`still pending after ${ms} ms`); })]);

test("an event mid-batch stops the spindle and no motion follows", async () => {
  const c = await controller((n) => {
    if (n === 3) c.event();
    return "complete";
  });
  const result = await within(c.driver.runProgram(MOVES));
  await Bun.sleep(20);
  expect(result).toMatchObject({ ok: false, cancelled: false });
  expect(result.errors.join()).toMatch(/machine event E7;.*Reconnect/);
  expect(c.afterStop()).toEqual(STOP);
  await c.driver.disconnect();
});

test("a refused command ends the job with a stop and spindle-off", async () => {
  const c = await controller((n) => (n === 3 ? "E1;" : "complete"));
  const result = await within(c.driver.runProgram(MOVES));
  expect(result).toMatchObject({ ok: false, cancelled: false });
  expect(result.errors.join()).toMatch(/LPKF E1:/);
  expect(c.afterStop()).toEqual(STOP);
  expect((await within(c.driver.runProgram(["G0 X5"]))).ok).toBe(true);
  await c.driver.disconnect();
});

test("an alarm turns the spindle off without clearing the alarm", async () => {
  const c = await controller((n) => (n === 3 ? "E102;" : "complete"));
  const result = await within(c.driver.runProgram(MOVES));
  expect(result.errors.join()).toMatch(/LPKF E102:/);
  expect(c.afterStop()).toEqual(["!ST;", "!RM0;"]);
  await c.driver.disconnect();
});

test("cancelling does not wait for a move that never completes", async () => {
  const c = await controller(() => "stall");
  const ac = new AbortController();
  const run = c.driver.runProgram(MOVES, { signal: ac.signal });
  await until(() => c.sent.some((s) => s.startsWith("PA")));
  ac.abort();
  expect(await within(run)).toMatchObject({ ok: false, cancelled: true, errors: [] });
  expect(c.afterStop()).toEqual(STOP);

  // The interrupted move finishing late is acknowledged and is not taken for another reply.
  const slot = c.completeStalled();
  await until(() => c.acks.includes(slot));
  expect((await c.driver.status()).state).toBe("idle");
  await c.driver.disconnect();
});

test("abort() ends a running job and jobs can run again afterwards", async () => {
  const c = await controller((n) => (n === 2 ? "stall" : "complete"));
  const run = c.driver.runProgram(MOVES);
  await until(() => c.sent.filter((s) => s.startsWith("PA")).length === 2);
  await within(c.driver.abort());
  expect(await within(run)).toMatchObject({ ok: false, cancelled: true });
  expect(c.afterStop()).toEqual(STOP);
  expect((await within(c.driver.runProgram(["G0 X5"]))).ok).toBe(true);
  await c.driver.disconnect();
});

test("losing the heartbeat stops a job that is waiting on a move", async () => {
  const c = await controller(() => "stall", { heartbeatTimeoutMs: 60 });
  c.heartbeat();
  const result = await within(c.driver.runProgram(MOVES));
  expect(result.errors.join()).toMatch(/heartbeat lost/);
  expect(c.afterStop()).toEqual(STOP);
  await c.driver.disconnect();
});

test("disconnect() during a stalled move stops the machine and returns", async () => {
  const c = await controller(() => "stall");
  const run = c.driver.runProgram(MOVES);
  await until(() => c.sent.some((s) => s.startsWith("PA")));
  await within(c.driver.disconnect());
  expect((await within(run)).ok).toBe(false);
  expect(c.afterStop()).toEqual(STOP);
});

test("S62: a stop is sent past a pending move and stays in step with late replies", async () => {
  const [host, peer] = createVirtualPair();
  const sent: string[] = [];
  let buf = "";
  peer.onData((chunk) => {
    buf += new TextDecoder().decode(chunk);
    for (let i; (i = buf.indexOf("\r")) >= 0; ) {
      const command = buf.slice(0, i);
      buf = buf.slice(i + 1);
      sent.push(command);
      if (command.startsWith("PA")) continue; // answered below, when the stop arrives
      if (command === "!ST;") void peer.write(new TextEncoder().encode("E0;\r"));
      const axis = /^!ON(\d)/.exec(command)?.[1];
      void peer.write(new TextEncoder().encode((axis ? `ON${axis},${axis}000` : command === "OS;" ? "OS0" : "E0") + ";\r"));
    }
  });
  const driver = new LpkfSmcu2Driver(host, { pollIntervalMs: 0 });
  await driver.connect();
  const ac = new AbortController();
  const run = driver.runProgram(["G0 X5", "G0 X6"], { signal: ac.signal });
  await until(() => sent.some((s) => s.startsWith("PA")));
  ac.abort();
  expect((await within(run)).cancelled).toBe(true);
  expect(sent.slice(sent.indexOf("!ST;"))).toEqual(STOP);
  expect((await driver.status()).mpos).toEqual({ x: 0, y: 1, z: -2 });
  await driver.disconnect();
});

/** Every entry point that can move the machine or start the spindle. */
const blocked = (d: LpkfDriver): Record<string, () => Promise<unknown>> => ({
  jog: () => d.jog({ mode: "relative", x: 1, feed: 300 }),
  home: () => d.home(),
  toolChange: () => d.toolChange(1),
  spindle: () => d.spindle(10000),
  resume: () => d.resume(),
  output: () => d.setOutput("vacuum", true),
  program: () => d.runProgram(["G0 X5"]),
  "raw move": () => d.sendCommand("PA1000,1000"),
  "raw spindle": () => d.sendCommand("!RM30"),
  "raw move after a query": () => d.sendCommand("OS;PA1000,1000"),
});

async function expectLatched(c: Awaited<ReturnType<typeof controller>>, message: RegExp) {
  const before = c.sent.length;
  for (const [name, action] of Object.entries(blocked(c.driver))) {
    const error = await within(action()).then(() => `${name} was allowed`, (e: Error) => e.message);
    expect(error).toMatch(message);
  }
  expect(c.sent.slice(before).filter((s) => !/^(OS|!ON\d);$/.test(s))).toEqual([]);
  // Status, stop, clear and spindle-off stay available, and do not release the latch.
  expect(await c.driver.status()).toMatchObject({ state: "alarm", alarm: expect.stringMatching(message) });
  await c.driver.spindle(0);
  await c.driver.unlock();
  await expect(c.driver.spindle(10000)).rejects.toThrow(message);
}

test("an event while idle blocks manual motion and spindle start until reconnect", async () => {
  const c = await controller(() => "complete");
  c.event();
  await until(() => c.sent.includes("!RM0;"));
  await expectLatched(c, /machine event E7;/);
  await c.driver.disconnect();
  await c.driver.connect();
  await c.driver.spindle(10000);
  expect(c.sent.at(-1)).toBe("!RM10;");
  await c.driver.disconnect();
});

for (const mode of ["silent", "ack-only", "refuse"] as const) {
  test(`cancelling with an unconfirmed stop (${mode}) is a failure and latches`, async () => {
    const c = await controller(() => "stall", { ackTimeoutMs: 60 }, mode);
    const alarms: string[] = [];
    c.driver.onEvent((e) => { if (e.type === "alarm") alarms.push(e.code); });
    const ac = new AbortController();
    const run = c.driver.runProgram(MOVES, { signal: ac.signal });
    await until(() => c.sent.some((s) => s.startsWith("PA")));
    ac.abort();
    const jog = c.driver.jog({ mode: "relative", x: 1, feed: 300 }).then(() => "allowed", (e: Error) => e.message);
    const result = await within(run);
    expect(result).toMatchObject({ ok: false, cancelled: false, stopUnconfirmed: true });
    expect(result.errors.join()).toMatch(/stop not confirmed/);
    expect(await within(jog)).toMatch(/stop not confirmed/); // requested while the stop was pending
    expect(alarms).toContain("STOP_UNCONFIRMED");
    expect(c.afterStop()).toEqual(STOP);
    await expectLatched(c, /stop not confirmed/);
    await within(c.driver.disconnect());
  });
}

test("abort() rejects when the stop is not confirmed", async () => {
  const c = await controller(() => "complete", { ackTimeoutMs: 60 }, "silent");
  await expect(within(c.driver.abort())).rejects.toThrow(/stop not confirmed/);
  await c.driver.disconnect();
});
