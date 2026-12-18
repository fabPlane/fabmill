/**
 * Bridge smoke test (acceptance check): real Bun.serve on an ephemeral loopback port, real grbl
 * driver, real simulator machine, driven entirely through @fab-mill/client over HTTP + SSE.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { BridgeError, createClient, type FabMillClient } from "@fab-mill/client";
import type { MachineEvent } from "@fab-mill/protocol";
import { startBridge, type RunningBridge } from "../src";

const MACHINE_CHANGING = [
  "machine_connect",
  "machine_disconnect",
  "machine_home",
  "machine_unlock",
  "machine_jog",
  "machine_set_work_origin",
  "machine_tool_change",
  "machine_spindle",
  "machine_set_output",
  "machine_send_command",
  "machine_run_gcode",
  "machine_feed_hold",
  "machine_resume",
  "machine_abort",
  "job_cancel",
];
const READ_ONLY = [
  "machine_list_drivers",
  "machine_list_presets",
  "machine_list_sessions",
  "machine_status",
  "machine_info",
  "job_status",
  "cam_pcb_job",
  "sim_trace",
];

let running: RunningBridge;
let client: FabMillClient;

beforeAll(() => {
  running = startBridge({ hostname: "127.0.0.1", port: 0, token: null });
  client = createClient({ baseUrl: running.url });
});
afterAll(async () => {
  await running.stop();
});

describe("bridge smoke", () => {
  test("health → tools → connect simulator → status → run G-code with SSE → disconnect", async () => {
    expect(running.port).toBeGreaterThan(0);
    expect(running.url).toBe(`http://127.0.0.1:${running.port}`);

    const health = await client.health();
    expect(health).toMatchObject({ ok: true, name: "fab-mill-bridge", sessions: 0 });

    const tools = await client.tools();
    const byName = new Map(tools.map((t) => [t.name, t]));
    for (const name of MACHINE_CHANGING) {
      const t = byName.get(name);
      expect([name, t?.localOnly, t?.annotations.destructiveHint, t?.annotations.readOnlyHint]).toEqual([
        name,
        true,
        true,
        false,
      ]);
    }
    for (const name of READ_ONLY) {
      const t = byName.get(name);
      expect([name, t?.annotations.readOnlyHint, t?.annotations.destructiveHint, t?.localOnly]).toEqual([
        name,
        true,
        false,
        false,
      ]);
    }

    const drivers = await client.call<{ drivers: Array<{ id: string }> }>("machine_list_drivers");
    expect(drivers.drivers.map((d) => d.id).sort()).toEqual(["carvera", "grbl", "lpkf"]);

    // SSE subscription first, so every event of the job is observed live.
    const events: MachineEvent[] = [];
    const ac = new AbortController();
    let resolveJobDone!: () => void;
    const jobDone = new Promise<void>((r) => (resolveJobDone = r));
    const stream = client.events({
      signal: ac.signal,
      onEvent: (e) => {
        events.push(e);
        if (e.type === "machine.job" && e.phase !== "started") resolveJobDone();
      },
    });

    const session = await client.connect({
      driver: "grbl",
      transport: { kind: "simulator", preset: "fabmill-v1" },
    });
    expect(session.sessionId).toBeTruthy();
    expect(session.driver).toBe("grbl");
    expect((await client.health()).sessions).toBe(1);

    const status = await client.status(session.sessionId);
    expect(status.state).toBe("idle");
    for (const v of [status.mpos.x, status.mpos.y, status.mpos.z, status.wpos.x, status.wpos.y, status.wpos.z]) {
      expect(Number.isFinite(v)).toBe(true);
    }

    const run = await client.runGcode(session.sessionId, [
      "G21",
      "G90",
      "G0 Z-1",
      "G0 X10 Y10",
      "G1 Z-2 F300",
      "G1 X20 Y10 F600",
      "G1 X20 Y20",
      "G0 Z-1",
    ]);
    expect(run.jobId).toBeTruthy();
    await Promise.race([
      jobDone,
      Bun.sleep(20000).then(() => {
        throw new Error("job did not finish");
      }),
    ]);
    const job = await client.waitForJob(run.jobId);
    expect(job.phase).toBe("completed");
    expect(job.progress).toBe(1);

    const jobEvents = events.filter((e) => "jobId" in e && e.jobId === run.jobId);
    expect(jobEvents.some((e) => e.type === "machine.progress")).toBe(true);
    expect(jobEvents.filter((e) => e.type === "machine.job").map((e) => (e as { phase: string }).phase)).toEqual([
      "started",
      "completed",
    ]);
    expect(events.some((e) => e.type === "machine.connected" && e.sessionId === session.sessionId)).toBe(true);

    const after = await client.status(session.sessionId);
    expect(after.state).toBe("idle");
    expect(after.wpos.x).toBeCloseTo(20, 3);
    expect(after.wpos.y).toBeCloseTo(20, 3);

    const trace = await client.call<{ summary: { travelMm: { cut: number } }; svg: string }>("sim_trace", {
      sessionId: session.sessionId,
    });
    expect(trace.summary.travelMm.cut).toBeGreaterThan(19);
    expect(trace.svg).toContain("<svg");

    await client.disconnect(session.sessionId);
    expect(await client.sessions()).toEqual([]);
    const gone = await client.status(session.sessionId).catch((e: unknown) => e);
    expect(gone).toBeInstanceOf(BridgeError);
    expect((gone as BridgeError).code).toBe("not_found");

    ac.abort();
    await stream;
  });

  test("hardware refused without allowHardware; unknown tool is not_found", async () => {
    const err = await client
      .connect({ driver: "grbl", transport: { kind: "tcp", host: "192.0.2.10", port: 23 } })
      .catch((e: unknown) => e);
    expect((err as BridgeError).code).toBe("precondition");
    expect((err as BridgeError).status).toBe(409);
    const nf = await client.call("does_not_exist").catch((e: unknown) => e);
    expect((nf as BridgeError).code).toBe("not_found");
    expect((nf as BridgeError).status).toBe(404);
  });

  test("bearer token enforced on a real server", async () => {
    const secured = startBridge({ hostname: "127.0.0.1", port: 0, token: "t0ken" });
    try {
      const anon = createClient({ baseUrl: secured.url });
      expect((await anon.health()).ok).toBe(true);
      const denied = await anon.tools().catch((e: unknown) => e);
      expect((denied as BridgeError).status).toBe(401);
      const authed = createClient({ baseUrl: secured.url, token: "t0ken" });
      expect((await authed.tools()).length).toBe(MACHINE_CHANGING.length + READ_ONLY.length);
    } finally {
      await secured.stop();
    }
  });
});
