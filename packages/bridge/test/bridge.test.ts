/**
 * Bridge unit tests with a fake driver (no wire protocol): tool hints, HTTP envelope and status
 * mapping, hardware opt-in, remote/localOnly refusal, bearer token, origin check, jobs, SSE and
 * the MCP endpoint. Everything goes through app.request, so no sockets are opened.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { MachineEvent } from "@fab-mill/protocol";
import { createBridge, type Bridge } from "../src";
import { created, fakeRegistry } from "./fake-driver";

const DESTRUCTIVE = [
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

const bridges: Bridge[] = [];
function make(opts: Parameters<typeof createBridge>[0] = {}): Bridge {
  const b = createBridge({ registry: fakeRegistry(), token: null, sseKeepAliveMs: 50, ...opts });
  bridges.push(b);
  return b;
}
afterEach(async () => {
  for (const b of bridges.splice(0)) await b.close();
  created.length = 0;
});

const REMOTE = { remoteAddress: "10.1.2.3" };
const LOCAL = { remoteAddress: "127.0.0.1" };

async function post(b: Bridge, name: string, body: unknown, env: object = LOCAL) {
  const res = await b.app.request(
    `/tools/${name}`,
    { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
    env,
  );
  return { status: res.status, body: (await res.json()) as any };
}

async function connectSim(b: Bridge): Promise<string> {
  const r = await post(b, "machine_connect", { driver: "grbl", transport: { kind: "simulator", preset: "fabmill-v1" } });
  expect(r.status).toBe(200);
  return r.body.result.sessionId as string;
}

describe("tool registry", () => {
  test("every machine-changing tool is localOnly + destructive; read tools are read-only", () => {
    const b = make();
    const tools = b.tools.describe();
    expect(tools.map((t) => t.name).sort()).toEqual([...DESTRUCTIVE, ...READ_ONLY].sort());
    for (const t of tools) {
      if (DESTRUCTIVE.includes(t.name)) {
        expect([t.name, t.localOnly, t.annotations.destructiveHint, t.annotations.readOnlyHint]).toEqual([
          t.name,
          true,
          true,
          false,
        ]);
      } else {
        expect([t.name, t.localOnly, t.annotations.destructiveHint, t.annotations.readOnlyHint]).toEqual([
          t.name,
          false,
          false,
          true,
        ]);
      }
    }
    expect(tools.find((t) => t.name === "machine_run_gcode")!.longRunning).toBe(true);
    expect(tools.find((t) => t.name === "cam_pcb_job")!.toolset).toBe("cam");
    expect(tools.find((t) => t.name === "sim_trace")!.toolset).toBe("sim");
  });
});

describe("HTTP routes", () => {
  test("health, tools, sessions", async () => {
    const b = make();
    const h = await (await b.app.request("/health")).json();
    expect(h).toEqual({ ok: true, name: "fab-mill-bridge", version: expect.any(String), sessions: 0 });
    const t = (await (await b.app.request("/tools")).json()) as { tools: unknown[] };
    expect(t.tools.length).toBe(DESTRUCTIVE.length + READ_ONLY.length);
    await connectSim(b);
    const s = (await (await b.app.request("/sessions")).json()) as { sessions: any[] };
    expect(s.sessions).toHaveLength(1);
    expect(s.sessions[0].model).toBe("Fake Mill");
  });

  test("unknown tool → 404 not_found; bad JSON → 400; bad args → 400", async () => {
    const b = make();
    const r = await post(b, "no_such_tool", {});
    expect(r.status).toBe(404);
    expect(r.body).toEqual({ ok: false, error: { code: "not_found", message: expect.any(String) } });
    const bad = await b.app.request("/tools/machine_list_presets", { method: "POST", body: "{nope" });
    expect(bad.status).toBe(400);
    const args = await post(b, "machine_status", {});
    expect(args.status).toBe(400);
    expect(args.body.error.code).toBe("invalid_args");
    const nf = await b.app.request("/nowhere");
    expect(nf.status).toBe(404);
    const job = await b.app.request("/jobs/job_missing");
    expect(job.status).toBe(404);
  });

  test("hardware transports are refused without allowHardware", async () => {
    const b = make();
    const tcp = await post(b, "machine_connect", { driver: "grbl", transport: { kind: "tcp", host: "192.0.2.1", port: 23 } });
    expect(tcp.status).toBe(409);
    expect(tcp.body.error.code).toBe("precondition");
    expect(tcp.body.error.message).toContain("allowHardware");
    const serial = await post(b, "machine_connect", {
      driver: "grbl",
      transport: { kind: "serial", path: "/dev/null-fab-mill-test", baudRate: 115200 },
    });
    expect(serial.status).toBe(409);
    expect(serial.body.error.code).toBe("precondition");
    expect(created).toHaveLength(0);
  });

  test("unknown preset / driver → not_found", async () => {
    const b = make();
    const p = await post(b, "machine_connect", { driver: "grbl", transport: { kind: "simulator", preset: "nope" } });
    expect(p.body.error.code).toBe("not_found");
    const d = await post(b, "machine_connect", { driver: "lpkf", transport: { kind: "simulator" } });
    expect(d.body.error.code).toBe("not_found");
  });

  test("remote callers cannot call localOnly tools but can read", async () => {
    const b = make();
    const sid = await connectSim(b);
    for (const name of ["machine_home", "machine_jog", "machine_connect", "machine_run_gcode", "job_cancel"]) {
      const r = await post(b, name, { sessionId: sid, x: 1, jobId: "x", lines: ["G0 X1"] }, REMOTE);
      expect([name, r.status, r.body.error?.code]).toEqual([name, 409, "precondition"]);
    }
    expect(created[0]!.calls).not.toContain("home");
    const ok = await post(b, "machine_status", { sessionId: sid }, REMOTE);
    expect(ok.status).toBe(200);
    expect(ok.body.result.state).toBe("idle");
    // IPv6 loopback forms count as local
    for (const addr of ["::1", "::ffff:127.0.0.1"]) {
      const r = await post(b, "machine_home", { sessionId: sid }, { remoteAddress: addr });
      expect(r.status).toBe(200);
    }
  });

  test("bearer token guards everything except /health", async () => {
    const b = make({ token: "s3cret" });
    expect((await b.app.request("/health")).status).toBe(200);
    expect((await b.app.request("/tools")).status).toBe(401);
    expect((await b.app.request("/tools", { headers: { authorization: "Bearer wrong" } })).status).toBe(401);
    expect((await b.app.request("/tools", { headers: { authorization: "Bearer s3cret" } })).status).toBe(200);
    expect((await b.app.request("/mcp", { method: "POST", body: "{}" })).status).toBe(401);
  });

  test("cross-origin browser requests are refused", async () => {
    const b = make();
    const r = await b.app.request("/tools/machine_list_presets", {
      method: "POST",
      headers: { origin: "https://evil.example" },
      body: "{}",
    });
    expect(r.status).toBe(403);
    const ok = await b.app.request("/tools", { headers: { origin: "http://localhost:5173" } });
    expect(ok.status).toBe(200);
  });
});

describe("machine tools", () => {
  test("connect publishes events, actions reach the driver, disconnect cleans up", async () => {
    const b = make();
    const events: MachineEvent[] = [];
    b.bus.subscribe((e) => events.push(e.event));
    const sid = await connectSim(b);
    expect(events[0]).toEqual({ type: "machine.connected", sessionId: sid, driver: "grbl" });
    expect((await post(b, "machine_jog", { sessionId: sid, x: 5 })).status).toBe(200);
    expect((await post(b, "machine_jog", { sessionId: sid })).body.error.code).toBe("invalid_args");
    for (const [name, extra] of [
      ["machine_unlock", {}],
      ["machine_set_work_origin", { x: 0, y: 0 }],
      ["machine_tool_change", { tool: 2 }],
      ["machine_spindle", { rpm: 10000 }],
      ["machine_set_output", { output: "vacuum", on: true }],
      ["machine_feed_hold", {}],
      ["machine_resume", {}],
      ["machine_abort", {}],
    ] as const) {
      const r = await post(b, name, { sessionId: sid, ...extra });
      expect([name, r.status]).toEqual([name, 200]);
    }
    expect(created[0]!.calls).toEqual(["jog", "unlock", "origin", "tool", "spindle", "output", "hold", "resume", "abort"]);
    const send = await post(b, "machine_send_command", { sessionId: sid, line: "$I" });
    expect(send.body.result.reply).toEqual(["echo $I"]);
    const info = await post(b, "machine_info", { sessionId: sid });
    expect(info.body.result.machine.model).toBe("Fake Mill");

    created[0]!.fire({ type: "alarm", code: "1", message: "hard limit" });
    expect(events.at(-1)).toEqual({ type: "machine.alarm", sessionId: sid, code: "1", message: "hard limit" });

    const sim = await post(b, "sim_trace", { sessionId: sid });
    expect(sim.status).toBe(200);
    expect(sim.body.result.svg).toStartWith("<svg");
    expect(sim.body.result.summary.preset).toBe("fabmill-v1");

    expect((await post(b, "machine_disconnect", { sessionId: sid })).status).toBe(200);
    expect(events.at(-1)).toEqual({ type: "machine.disconnected", sessionId: sid });
    expect(b.sessions.size).toBe(0);
    expect((await post(b, "machine_status", { sessionId: sid })).status).toBe(404);
  });

  test("run_gcode streams progress and job phases; job_status reports completion", async () => {
    const b = make();
    const events: MachineEvent[] = [];
    b.bus.subscribe((e) => events.push(e.event));
    const sid = await connectSim(b);
    const r = await post(b, "machine_run_gcode", { sessionId: sid, gcode: "G0 X1\nG0 X2\n\nG0 X3\n", wait: true });
    expect(r.status).toBe(200);
    expect(r.body.result.lines).toBe(3);
    expect(r.body.result.result.ok).toBe(true);
    const jobId = r.body.result.jobId as string;
    const mine = events.filter((e) => "jobId" in e && e.jobId === jobId);
    expect(mine.map((e) => (e.type === "machine.job" ? e.phase : e.type))).toEqual([
      "started",
      "machine.progress",
      "machine.progress",
      "machine.progress",
      "completed",
    ]);
    const st = await post(b, "job_status", { jobId });
    expect(st.body.result.phase).toBe("completed");
    expect(st.body.result.progress).toBe(1);
    const viaRoute = (await (await b.app.request(`/jobs/${jobId}`)).json()) as any;
    expect(viaRoute.phase).toBe("completed");
  });

  test("failed program → failed phase; job_cancel → cancelled; busy machine refuses motion", async () => {
    const b = make();
    const events: MachineEvent[] = [];
    b.bus.subscribe((e) => events.push(e.event));
    const sid = await connectSim(b);
    const fail = await post(b, "machine_run_gcode", { sessionId: sid, lines: ["G0 X1", "FAIL"], wait: true });
    expect(fail.body.error.code).toBe("internal");
    expect(events.at(-1)).toMatchObject({ type: "machine.job", phase: "failed" });

    created[0]!.lineDelayMs = 20;
    const long = await post(b, "machine_run_gcode", { sessionId: sid, lines: Array(200).fill("G1 X1 F100") });
    const jobId = long.body.result.jobId as string;
    const busy = await post(b, "machine_jog", { sessionId: sid, x: 1 });
    expect(busy.body.error.code).toBe("precondition");
    await Bun.sleep(30);
    const c = await post(b, "job_cancel", { jobId });
    expect(c.body.result.cancelled).toBe(true);
    for (let i = 0; i < 50 && b.jobs.get(jobId)!.phase === "running"; i++) await Bun.sleep(10);
    expect(b.jobs.get(jobId)!.phase).toBe("cancelled");
    expect(events.at(-1)).toMatchObject({ type: "machine.job", jobId, phase: "cancelled" });
    expect(b.sessions.get(sid).activeJobId).toBeNull();
  });

  test("job_cancel with an unconfirmed stop → failed, not cancelled", async () => {
    const b = make();
    const events: MachineEvent[] = [];
    b.bus.subscribe((e) => events.push(e.event));
    const sid = await connectSim(b);
    created[0]!.lineDelayMs = 20;
    created[0]!.stopUnconfirmed = true;
    const run = await post(b, "machine_run_gcode", { sessionId: sid, lines: Array(200).fill("G1 X1 F100") });
    const jobId = run.body.result.jobId as string;
    await Bun.sleep(30);
    await post(b, "job_cancel", { jobId });
    for (let i = 0; i < 50 && b.jobs.get(jobId)!.phase === "running"; i++) await Bun.sleep(10);
    expect(b.jobs.get(jobId)).toMatchObject({ phase: "failed", error: expect.stringContaining("stop not confirmed") });
    expect(events.at(-1)).toMatchObject({ type: "machine.job", jobId, phase: "failed" });
  });
});

describe("cam_pcb_job", () => {
  const DRILL = ["M48", "METRIC", "T1C0.800", "%", "G90", "G05", "T1", "X1.0Y1.0", "X6.0Y1.0", "X6.0Y4.0", "M30", ""].join("\n");

  test("drill-only job from Excellon contents", async () => {
    const b = make();
    const r = await post(b, "cam_pcb_job", { drill: DRILL }, REMOTE);
    expect(r.status).toBe(200);
    expect(r.body.result.kind).toBe("drill");
    expect(r.body.result.holes).toBe(3);
    expect(r.body.result.gcode.length).toBe(r.body.result.lineCount);
  });

  test("paths are local-only; missing inputs are invalid", async () => {
    const b = make({ readFile: async () => DRILL });
    expect((await post(b, "cam_pcb_job", { drillPath: "/tmp/x.drl" }, REMOTE)).body.error.code).toBe("precondition");
    const local = await post(b, "cam_pcb_job", { drillPath: "/tmp/x.drl", includeGcode: false });
    expect(local.body.result.holes).toBe(3);
    expect(local.body.result.gcode).toBeUndefined();
    expect((await post(b, "cam_pcb_job", {})).body.error.code).toBe("invalid_args");
  });
});

describe("SSE /events", () => {
  async function readFrames(res: Response, n: number): Promise<string[]> {
    const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
    let buf = "";
    const frames: string[] = [];
    while (frames.length < n) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += value;
      let i: number;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const f = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (f.includes("data:")) frames.push(f);
      }
    }
    await reader.cancel();
    return frames;
  }

  test("frames, Last-Event-ID catch-up, filters and cleanup", async () => {
    const b = make();
    const sid = await connectSim(b);
    const ac = new AbortController();
    const live = await b.app.request("/events", { signal: ac.signal });
    expect(live.headers.get("content-type")).toContain("text/event-stream");
    const pending = readFrames(live, 1);
    b.bus.publish({ type: "machine.message", sessionId: sid, level: "info", text: "hello" });
    const [frame] = await pending;
    expect(frame).toMatch(/^id: \d+\nevent: machine.message\ndata: \{.*"hello".*\}$/m);
    ac.abort();

    // catch-up from id 0 replays the connected + message events, filtered by type
    const res = await b.app.request("/events?types=machine.connected,machine.message", {
      headers: { "last-event-id": "0" },
    });
    const frames = await readFrames(res, 2);
    expect(frames[0]).toContain("event: machine.connected");
    expect(frames[1]).toContain("event: machine.message");
    await b.close();
  });
});

describe("MCP endpoint", () => {
  const HEADERS = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  async function rpc(b: Bridge, body: unknown, env: object = LOCAL) {
    const res = await b.app.request("/mcp", { method: "POST", headers: HEADERS, body: JSON.stringify(body) }, env);
    return { status: res.status, body: (await res.json()) as any };
  }

  test("initialize + tools/list expose annotations", async () => {
    const b = make();
    const init = await rpc(b, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } },
    });
    expect(init.status).toBe(200);
    expect(init.body.result.serverInfo.name).toBe("fab-mill-bridge");
    const list = await rpc(b, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    const tools = list.body.result.tools as any[];
    expect(tools).toHaveLength(DESTRUCTIVE.length + READ_ONLY.length);
    const jog = tools.find((t) => t.name === "machine_jog");
    expect(jog.annotations).toMatchObject({ destructiveHint: true, readOnlyHint: false });
    expect(jog._meta).toMatchObject({ localOnly: true, toolset: "machine" });
    expect(jog.inputSchema.properties.sessionId).toBeDefined();
    const status = tools.find((t) => t.name === "machine_status");
    expect(status.annotations).toMatchObject({ destructiveHint: false, readOnlyHint: true });
  });

  test("tools/call works locally and refuses localOnly tools remotely", async () => {
    const b = make();
    const call = (name: string, args: object, env: object) =>
      rpc(b, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name, arguments: args } }, env);
    const presets = await call("machine_list_presets", {}, REMOTE);
    expect(presets.body.result.isError).toBeFalsy();
    expect(presets.body.result.structuredContent.presets.length).toBeGreaterThan(0);
    const refused = await call(
      "machine_connect",
      { driver: "grbl", transport: { kind: "simulator", preset: "fabmill-v1" } },
      REMOTE,
    );
    expect(refused.body.result.isError).toBe(true);
    expect(refused.body.result.content[0].text).toStartWith("precondition:");
    const ok = await call("machine_connect", { driver: "grbl", transport: { kind: "simulator", preset: "fabmill-v1" } }, LOCAL);
    expect(ok.body.result.structuredContent.sessionId).toStartWith("ms_");
  });
});
