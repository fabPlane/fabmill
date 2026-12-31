import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildClient, createWebApp, parseWebArgs, SEG_STRIDE, type RunView } from "../src";

const A13 = join(import.meta.dir, "../../../examples/a13-2l");
const web = createWebApp({ client: { html: "<html>ui</html>", js: "/*js*/", css: "/*css*/" } });
afterAll(() => web.close());
const req = (path: string, init?: RequestInit) => web.app.request(path, init);

async function runSample(preset: string): Promise<RunView> {
  const res = await req("/api/run", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sample: "a13-2l", preset }),
  });
  const body = (await res.json()) as { ok: boolean; run: RunView; error?: string };
  expect(body.error).toBeUndefined();
  expect(body.ok).toBe(true);
  return body.run;
}

describe("web app API", () => {
  test("health, presets, samples, UI", async () => {
    expect(((await (await req("/api/health")).json()) as { ok: boolean }).ok).toBe(true);
    const presets = (await (await req("/api/presets")).json()) as { presets: Array<{ id: string; atcSlots: number }> };
    expect(presets.presets.map((p) => p.id)).toEqual(expect.arrayContaining(["fabmill-v1", "lpkf-s63", "carvera-c1"]));
    expect(presets.presets.find((p) => p.id === "fabmill-v1")!.atcSlots).toBe(10);
    const samples = (await (await req("/api/samples")).json()) as { samples: Array<{ id: string }> };
    expect(samples.samples.map((s) => s.id)).toContain("a13-2l");
    expect(await (await req("/")).text()).toContain("ui");
    expect((await req("/app.js")).headers.get("content-type")).toContain("javascript");
  });

  test("POST /api/run on a sample: view model, binary trace and G-code download", async () => {
    const run = await runSample("fabmill-v1");
    expect(run.summary.simulation.ok).toBe(true);
    expect(run.board.width).toBeCloseTo(60, 3);
    expect(run.tools.map((t) => t.number)).toEqual([1, 2, 3]);
    expect(run.drills).toHaveLength(8);
    expect(run.heightMap).not.toBeNull();
    expect(run.tabs).toHaveLength(4);
    expect(run.toolPlan.fitsRack).toBe(true);
    expect(run.depth.isolation.targetMm).toBe(0.05);
    expect(run.dfm?.violations).toBe(3);
    expect(run.files.filter((f) => f.used).map((f) => f.role).sort()).toEqual(["copper-top", "drill", "edge"]);

    const trace = await req(run.trace.url);
    expect(trace.headers.get("content-type")).toBe("application/octet-stream");
    expect((await trace.arrayBuffer()).byteLength).toBe(run.trace.segments * SEG_STRIDE * 4);

    const g = await req(run.gcode.url);
    expect(g.headers.get("content-disposition")).toContain(".gcode");
    const text = await g.text();
    expect(text.split("\n").filter(Boolean)).toHaveLength(run.gcode.lines);
    expect(text).toContain("M30");
    expect((await req(`/api/runs/${run.id}/trace.svg`)).headers.get("content-type")).toBe("image/svg+xml");
    expect((await req(`/api/runs/${run.id}`)).status).toBe(200);
  });

  test("lpkf-s63 preset", async () => {
    const run = await runSample("lpkf-s63");
    expect(run.preset.atcSlots).toBe(15);
    expect(run.summary.simulation.ok).toBe(true);
  });

  test("multipart upload of a Gerber set", async () => {
    const form = new FormData();
    for (const n of ["REVH_MAIN_A13_2L-F_Cu.gtl", "REVH_MAIN_A13_2L-Edge_Cuts.gm1", "REVH_MAIN_A13_2L.drl", "REVH_MAIN_A13_2L-B_Cu.gbl"]) {
      form.append("files", new File([readFileSync(join(A13, n))], n));
    }
    form.append("preset", "fabmill-v1");
    form.append("options", JSON.stringify({ isolation: { passes: 1 }, autolevel: { enabled: false } }));
    const body = (await (await req("/api/run", { method: "POST", body: form })).json()) as { ok: boolean; run: RunView };
    expect(body.ok).toBe(true);
    expect(body.run.heightMap).toBeNull();
    expect(body.run.files.find((f) => f.role === "copper-bottom")?.used).toBe(false);
  });

  test("errors: no copper, unknown preset, unknown run, remote folder read", async () => {
    const noCopper = await req("/api/run", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ files: [{ name: "a.drl", text: "M48\nMETRIC\nT1C1.0\n%\nT1\nX1.0Y1.0\nM30" }] }) });
    expect(noCopper.status).toBe(400);
    const badPreset = await req("/api/run", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sample: "a13-2l", preset: "nope" }) });
    expect(badPreset.status).toBe(400);
    expect((await req("/api/runs/zzz/job.gcode")).status).toBe(404);
    const remote = await web.app.request(
      "/api/run",
      { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ dir: A13 }) },
      { remoteAddress: "10.0.0.5" },
    );
    expect(remote.status).toBe(403);
    expect((await req("/api/health", { headers: { origin: "https://evil.example" } })).status).toBe(403);
  });

  test("embedded bridge: connect simulator, home, jog, status, run G-code, disconnect", async () => {
    expect(((await (await req("/bridge/health")).json()) as { ok: boolean }).ok).toBe(true);
    const call = async (name: string, input: unknown) => {
      const r = await req(`/bridge/tools/${name}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) });
      const b = (await r.json()) as { ok: boolean; result: any; error?: { message: string } };
      if (!b.ok) throw new Error(b.error?.message);
      return b.result;
    };
    const s = await call("machine_connect", { driver: "grbl", transport: { kind: "simulator", preset: "fabmill-v1" } });
    expect(s.sessionId).toBeString();
    await call("machine_home", { sessionId: s.sessionId });
    await call("machine_jog", { sessionId: s.sessionId, x: 10, y: 5, feed: 2000 });
    const st = await call("machine_status", { sessionId: s.sessionId });
    expect(st.state).toBe("idle");
    expect(st.mpos.x).toBeCloseTo(10, 2);
    const job = await call("machine_run_gcode", { sessionId: s.sessionId, gcode: "G21 G90\nG0 X20 Y20\nG0 Z-1", wait: true });
    expect(job.result.ok).toBe(true);
    await call("machine_disconnect", { sessionId: s.sessionId });
    for (const model of ["S62", "S63", "S64", "S103", "S104"]) {
      const session = await call("machine_connect", {
        driver: "lpkf", transport: { kind: "simulator", preset: "lpkf-" + model.toLowerCase() },
      });
      expect(session.model).toBe("LPKF ProtoMat " + model);
      await call("machine_disconnect", { sessionId: session.sessionId });
    }
    // LPKF is simulator-only, whatever the opt-in says.
    await expect(call("machine_connect", {
      driver: "lpkf", model: "S103", allowHardware: true, transport: { kind: "tcp", host: "127.0.0.1", port: 1 },
    })).rejects.toThrow(/simulator-only/);
    // Real hardware stays gated.
    await expect(call("machine_connect", { driver: "grbl", transport: { kind: "tcp", host: "127.0.0.1", port: 1 } })).rejects.toThrow();
  });

  test("the bridge SSE stream is reachable through /bridge/events", async () => {
    const ac = new AbortController();
    const res = await req("/bridge/events", { signal: ac.signal });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    ac.abort();
  });
});

describe("web app CLI", () => {
  test("port from --port, then PORT, then 4320", () => {
    expect(parseWebArgs([], {}).port).toBe(4320);
    expect(parseWebArgs([], { PORT: "5001" }).port).toBe(5001);
    expect(parseWebArgs(["--port", "5002"], { PORT: "5001" }).port).toBe(5002);
    expect(parseWebArgs(["--samples", "a,b"], { FAB_MILL_SAMPLE_DIRS: "c" }).sampleDirs).toEqual(["a", "b", "c"]);
    expect(parseWebArgs([], {}).allowHardware).toBe(false);
    expect(() => parseWebArgs(["--port", "x"], {})).toThrow();
  });

  test("the browser client bundles", async () => {
    const c = await buildClient();
    expect(c.js.length).toBeGreaterThan(10000);
    expect(c.html).toContain("/app.js");
  });

  test("the app entry stays up until SIGTERM and serves the UI", async () => {
    // Spawn the Bun binary on main.ts directly, not `bun run app`: on Linux the package-script
    // path goes through a shell that dies with 143 on SIGTERM instead of letting main.ts exit 0.
    const main = join(import.meta.dir, "../src/main.ts");
    const proc = Bun.spawn([process.execPath, main, "--port", "0"], { cwd: join(import.meta.dir, "../../.."), stdout: "pipe", stderr: "pipe" });
    const reader = proc.stdout.getReader();
    let buf = "";
    while (!/listening on (http:\/\/\S+)/.test(buf)) {
      const { value, done } = await reader.read();
      if (done) throw new Error(`exited early: ${buf}`);
      buf += new TextDecoder().decode(value);
    }
    reader.releaseLock();
    const url = /listening on (http:\/\/\S+)/.exec(buf)![1]!;
    await Bun.sleep(1000);
    expect(proc.exitCode).toBeNull();
    expect(await (await fetch(url)).text()).toContain("fab_mill");
    expect(((await (await fetch(`${url}/bridge/health`)).json()) as { ok: boolean }).ok).toBe(true);
    proc.kill("SIGTERM");
    expect(await proc.exited).toBe(0);
  });
});
