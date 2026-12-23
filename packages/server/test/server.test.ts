import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertDiscoverable,
  connectionLink,
  ensureConfig,
  forbiddenLine,
  isFinished,
  launchdPlist,
  newToken,
  PairingRequests,
  parseServeArgs,
  prepareInChild,
  reachableAddresses,
  startServer,
  systemdUnit,
  type PairingReply,
  type RunningServer,
  type ServerInfo,
  type ServerJob,
  type StartServerOptions,
} from "../src";

const REPO = join(import.meta.dir, "../../..");
const BOARD = join(REPO, "examples/sample-board");
const GCODE = readFileSync(join(REPO, "examples/sample-pcb-job.gcode"));
// The real child process, started the way `bun run app` starts it.
const prepare = prepareInChild([process.execPath, join(REPO, "apps/web/src/main.ts")]);

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) await c();
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "fab-mill-server-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function start(o: Partial<StartServerOptions> = {}): Promise<RunningServer> {
  const s = await startServer({
    stateDir: o.stateDir ?? tempDir(),
    version: "9.9.9",
    machine: { preset: "fabmill-v1", speed: 5000 },
    host: "127.0.0.1",
    port: 0,
    name: "bench",
    prepare,
    ...o,
  });
  cleanup.push(() => s.stop());
  return s;
}

const slow = { preset: "fabmill-v1", speed: 20 };

function client(s: RunningServer, token = s.config.clientToken) {
  const call = async <T>(path: string, init: RequestInit = {}) => {
    const res = await fetch(`http://127.0.0.1:${s.port}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${token}`, ...(init.headers as Record<string, string>) },
    });
    return { status: res.status, body: (await res.json()) as T & { error?: { message: string } } };
  };
  const send = (files: File[], fields: Record<string, string> = {}) => {
    const form = new FormData();
    for (const f of files) form.append("files", f);
    for (const [k, v] of Object.entries(fields)) form.append(k, v);
    return call<{ job: ServerJob }>("/v1/jobs", { method: "POST", body: form });
  };
  const waitFor = async (id: string, ok: (j: ServerJob) => boolean): Promise<ServerJob> => {
    for (let i = 0; i < 1500; i++) {
      const { job } = (await call<{ job: ServerJob }>(`/v1/jobs/${id}`)).body;
      if (ok(job)) return job;
      if (isFinished(job.state)) throw new Error(`job ended ${job.state}: ${job.error}`);
      await Bun.sleep(10);
    }
    throw new Error("timed out waiting for the job");
  };
  const act = (id: string, action: string) => call<{ job: ServerJob }>(`/v1/jobs/${id}/${action}`, { method: "POST" });
  return { call, send, waitFor, act };
}

const gcode = (name = "part.gcode") => new File([GCODE], name);
const boardFiles = () => readdirSync(BOARD).map((n) => new File([readFileSync(join(BOARD, n))], n));

describe("jobs", () => {
  test("a Gerber set is turned into G-code and milled on the simulator", async () => {
    const c = client(await start());
    const sent = await c.send(boardFiles());
    expect(sent.status).toBe(201);
    expect(sent.body.job).toMatchObject({ state: "preparing", source: "gerber" });
    const done = await c.waitFor(sent.body.job.id, (j) => j.state === "completed");
    expect(done).toMatchObject({ progress: 1, name: "sample" });
    expect(done.lines).toBeGreaterThan(50);
    expect(done.estimateSeconds).toBeGreaterThan(10);
  }, 30_000);

  test("G-code jobs run one at a time, in order", async () => {
    const c = client(await start());
    const a = (await c.send([gcode("a.gcode")])).body.job;
    const b = (await c.send([gcode("b.gcode")], { name: "second" })).body.job;
    const doneB = await c.waitFor(b.id, (j) => j.state === "completed");
    const doneA = await c.waitFor(a.id, (j) => j.state === "completed");
    expect(doneB.name).toBe("second");
    expect(doneA.finishedAt! <= doneB.startedAt!).toBe(true);
  }, 30_000);

  test("sending the same job again after a lost reply does not add a second one", async () => {
    const s = await start({ holdJobs: true });
    const c = client(s);
    const clientJobId = crypto.randomUUID();
    const one = (await c.send([gcode()], { clientJobId })).body.job;
    const two = (await c.send([gcode()], { clientJobId })).body.job;
    expect(two.id).toBe(one.id);
    expect(s.queue.list()).toHaveLength(1);
  });

  test("bad uploads fail before anything moves", async () => {
    const c = client(await start());
    const settings = (await c.send([new File(["G21\n$130=9999\n"], "x.gcode")])).body.job;
    const outside = (await c.send([new File(["G21 G90\nG53 G0 X9999\n"], "y.gcode")])).body.job;
    const empty = (await c.send([new File(["hello"], "notes.txt")])).body.job;
    const s1 = await c.waitFor(settings.id, (j) => j.state === "failed");
    expect(s1.error).toContain("controller command");
    const s2 = await c.waitFor(outside.id, (j) => j.state === "failed");
    expect(s2.error).toContain("pre-flight simulation failed");
    const s3 = await c.waitFor(empty.id, (j) => j.state === "failed");
    expect(s3.error).toContain("no top copper");
    for (const j of [s1, s2, s3]) expect(j.startedAt).toBeUndefined();
    expect((await c.send([])).status).toBe(400);
  }, 30_000);

  test("pause, resume and cancel from the client; the queue goes on after a cancel", async () => {
    const s = await start({ machine: slow });
    const c = client(s);
    const id = (await c.send([gcode()])).body.job.id;
    await c.waitFor(id, (j) => j.state === "running" && j.progress > 0);
    expect((await c.act(id, "pause")).status).toBe(200);
    await c.waitFor(id, (j) => j.state === "paused");
    const at = s.machine.status!.mpos;
    await Bun.sleep(600);
    expect(s.machine.status!.mpos).toEqual(at);
    expect((await c.act(id, "resume")).status).toBe(200);
    await c.waitFor(id, (j) => j.state === "running");
    await c.act(id, "cancel");
    await c.waitFor(id, (j) => j.state === "cancelled");
    const next = (await c.send([gcode()])).body.job.id;
    await c.waitFor(next, (j) => j.state === "running" && j.progress > 0);
  }, 30_000);

  test("nothing one job sets up carries over to the next", async () => {
    const s = await start({ machine: slow });
    const c = client(s);
    // Leaves inches, relative moves and a shifted work origin behind.
    const first = (await c.send([new File(["G21 G90 G17\nG10 L2 P1 X50 Y50 Z-20\nG54\nG0 X1\nG20 G91\n"], "a.gcode")])).body.job.id;
    await c.waitFor(first, (j) => j.state === "completed");
    const origin = s.machine.status!;
    expect(origin.mpos.x - origin.wpos.x).toBeCloseTo(50, 1);
    const second = (await c.send([new File(["G0 X5\n"], "b.gcode")])).body.job.id;
    await c.waitFor(second, (j) => j.state === "completed");
    expect(s.machine.status!.mpos.x - s.machine.status!.wpos.x).toBeCloseTo(0, 3);
    expect(s.machine.status!.wpos.x).toBeCloseTo(5, 1);
  }, 30_000);

  test("cancelling while the machine is homing stops it at once", async () => {
    const s = await start({ machine: { preset: "fabmill-v1", speed: 0.2 } });
    const c = client(s);
    const id = (await c.send([gcode()])).body.job.id;
    await c.waitFor(id, (j) => j.state === "running");
    await Bun.sleep(300);
    expect(s.queue.get(id).note).toBe("homing");
    const t = Date.now();
    await c.act(id, "cancel");
    await c.waitFor(id, (j) => j.state === "cancelled");
    expect(Date.now() - t).toBeLessThan(2000);
  }, 30_000);

  test("cancelled jobs pruned before their turn do not block later uploads", async () => {
    let go!: () => void;
    const gate = new Promise<void>((r) => (go = r));
    const s = await start({
      prepare: async () => {
        await gate;
        return { ok: true, gcode: "G21 G90\nG0 X1\n", warnings: [] };
      },
    });
    const file = () => [{ name: "x.gcode", data: "G0 X1" }];
    for (let i = 0; i < 130; i++) s.queue.cancel(s.queue.submit(file()).id);
    const last = s.queue.submit(file()).id;
    go();
    await client(s).waitFor(last, (j) => j.state === "completed");
  }, 30_000);

  test("a job outlives the client that sent it", async () => {
    const s = await start({ machine: { preset: "fabmill-v1", speed: 200 } });
    const child = Bun.spawn(
      [process.execPath, "-e", `
        const form = new FormData();
        form.append("files", new File([await Bun.file(process.env.JOB).text()], "part.gcode"));
        await fetch(process.env.URL + "/v1/jobs", { method: "POST", body: form, headers: { authorization: "Bearer " + process.env.TOKEN } });
        await new Promise(() => setInterval(() => {}, 1000));`],
      { env: { ...process.env, JOB: join(REPO, "examples/sample-pcb-job.gcode"), URL: `http://127.0.0.1:${s.port}`, TOKEN: s.config.clientToken } },
    );
    const c = client(s);
    while (s.queue.list().length === 0) await Bun.sleep(10);
    const id = s.queue.list()[0]!.id;
    await c.waitFor(id, (j) => j.state === "running");
    child.kill("SIGKILL");
    await child.exited;
    await c.waitFor(id, (j) => j.state === "completed");
  }, 30_000);
});

describe("restarts", () => {
  test("a running job becomes interrupted, a waiting one is held, and nothing starts by itself", async () => {
    const stateDir = tempDir();
    const first = await start({ stateDir, machine: slow });
    const c = client(first);
    const a = (await c.send([gcode("a.gcode")])).body.job.id;
    const b = (await c.send([gcode("b.gcode")])).body.job.id;
    await c.waitFor(a, (j) => j.state === "running");
    await c.waitFor(b, (j) => j.state === "queued");
    await first.stop();

    const second = await start({ stateDir });
    expect(second.config.clientToken).toBe(first.config.clientToken);
    const d = client(second);
    expect(second.queue.get(a)).toMatchObject({ state: "interrupted" });
    await Bun.sleep(200);
    expect(second.queue.get(b)).toMatchObject({ state: "held" });
    await d.act(b, "release");
    await d.waitFor(b, (j) => j.state === "completed");
  }, 30_000);
});

describe("who may do what", () => {
  test("every route but health needs a token, and web pages are refused", async () => {
    const s = await start();
    expect((await client(s, "x".repeat(43)).call("/v1/server")).status).toBe(401);
    expect((await fetch(`http://127.0.0.1:${s.port}/v1/jobs`)).status).toBe(401);
    expect((await fetch(`http://127.0.0.1:${s.port}/v1/jobs?token=${s.config.clientToken}`)).status).toBe(401);
    expect((await fetch(`http://127.0.0.1:${s.port}/v1/health`)).status).toBe(200);
    expect((await client(s).call("/v1/server", { headers: { origin: "http://localhost:3000" } })).status).toBe(403);
    const info = (await client(s).call<ServerInfo>("/v1/server")).body;
    expect(info).toMatchObject({ name: "bench", version: "9.9.9", holdJobs: false, machine: { kind: "simulator", state: "idle" } });
  });

  test("with held jobs, only the operator token can release or resume; the client can still stop", async () => {
    const s = await start({ holdJobs: true, machine: slow });
    const c = client(s);
    const op = client(s, s.config.operatorToken);
    const id = (await c.send([gcode()])).body.job.id;
    await c.waitFor(id, (j) => j.state === "held");
    const refused = await c.act(id, "release");
    expect(refused.status).toBe(403);
    expect(refused.body.error!.message).toContain(`fab-mill release ${id}`);
    expect((await op.act(id, "release")).status).toBe(200);
    await c.waitFor(id, (j) => j.state === "running" && j.progress > 0);
    await c.act(id, "pause");
    await c.waitFor(id, (j) => j.state === "paused");
    expect((await c.act(id, "resume")).status).toBe(403);
    await c.act(id, "cancel");
    await c.waitFor(id, (j) => j.state === "cancelled");
  }, 30_000);

  test("resetting the link revokes the old one on a running server", async () => {
    const stateDir = tempDir();
    const s = await start({ stateDir });
    const fresh = ensureConfig(stateDir, { clientToken: newToken() });
    expect((await client(s).call("/v1/server")).status).toBe(401);
    expect((await client(s, fresh.clientToken).call("/v1/server")).status).toBe(200);
  });

  test("tokens and jobs are private to the user", async () => {
    const stateDir = tempDir();
    await start({ stateDir });
    expect(statSync(stateDir).mode & 0o777).toBe(0o700);
    expect(statSync(join(stateDir, "server.json")).mode & 0o777).toBe(0o600);
  });
});

describe("connecting by code", () => {
  const ask = async (s: RunningServer, path = "/v1/pair?client=Matt%27s%20laptop", method = "POST") => {
    const r = await fetch(`http://127.0.0.1:${s.port}${path}`, { method });
    return { status: r.status, body: (await r.json()) as PairingReply };
  };

  test("the asker gets the token only after someone at the server approves its code", async () => {
    const s = await start({ discoverable: true });
    const op = client(s, s.config.operatorToken);
    const { status, body } = await ask(s);
    expect(status).toBe(201);
    expect(body.state).toBe("pending");
    expect(body.code).toMatch(/^\d{6}$/);
    expect(JSON.stringify(body)).not.toContain(s.config.clientToken);
    expect((await op.call("/v1/pairings")).body).toEqual({ requests: [{ code: body.code, client: "Matts laptop" }] } as never);
    // A client that is already connected cannot let others in, and the code alone gets nothing.
    expect((await client(s).call(`/v1/pairings/${body.code}/approve`, { method: "POST" })).status).toBe(403);
    expect((await ask(s, `/v1/pair/${body.code}`, "GET")).status).toBe(404);
    expect((await op.call(`/v1/pairings/${body.code}/approve`, { method: "POST" })).status).toBe(200);
    expect((await ask(s, `/v1/pair/${body.id}`, "GET")).body).toMatchObject({ state: "approved", token: s.config.clientToken, name: "bench" });
  });

  test("resetting the link also ends an approval that was not collected yet", async () => {
    const stateDir = tempDir();
    const s = await start({ discoverable: true, stateDir });
    const { body } = await ask(s);
    await client(s, s.config.operatorToken).call(`/v1/pairings/${body.code}/approve`, { method: "POST" });
    const fresh = ensureConfig(stateDir, { clientToken: newToken() });
    const late = await ask(s, `/v1/pair/${body.id}`, "GET");
    expect(late.status).toBe(404);
    expect(JSON.stringify(late.body)).not.toContain(fresh.clientToken);
  });

  test("a server that is not discoverable takes no requests", async () => {
    const s = await start();
    expect((await ask(s)).status).toBe(401);
  });

  test("denied and expired requests get no token, and requests are limited", () => {
    let now = 0;
    const p = new PairingRequests(() => now);
    const a = p.ask("a\u001b[31m");
    expect(a.client).toBe("a31m");
    expect(p.decide(a.code, "denied", "t").state).toBe("denied");
    expect(() => p.decide(a.code, "approved", "t")).toThrow("no connection request");
    for (let i = 0; i < 4; i++) p.ask("x");
    expect(() => p.ask("x")).toThrow("too many");
    now = 11 * 60_000;
    expect(() => p.get(a.id, "t")).toThrow("expired");
    expect(p.ask("y").state).toBe("pending");
  });
});

describe("setup helpers", () => {
  test("the id is kept, also for a config file that had none", () => {
    const dir = tempDir();
    const { id, ...old } = ensureConfig(dir);
    writeFileSync(join(dir, "server.json"), JSON.stringify(old));
    const upgraded = ensureConfig(dir).id;
    expect(ensureConfig(dir).id).toBe(upgraded);
    expect(id).toMatch(/^[0-9a-f]{16}$/);
  });

  test("discovery is refused where the announcement would not reach", () => {
    for (const h of ["127.0.0.1", "100.100.1.2"]) expect(() => assertDiscoverable(h)).toThrow("needs the local network");
    for (const h of ["0.0.0.0", "192.168.1.5"]) assertDiscoverable(h);
    expect(parseServeArgs(["--discoverable"]).discoverable).toBe(true);
  });

  test("serve options; real machines are refused", () => {
    expect(parseServeArgs(["--port", "5000", "--hold"])).toMatchObject({ port: 5000, holdJobs: true, machine: { preset: "fabmill-v1" } });
    expect(() => parseServeArgs(["--machine", "serial:/dev/ttyUSB0"])).toThrow("only drives the simulator");
    expect(() => parseServeArgs(["--port", "99999"])).toThrow("invalid port");
  });

  test("link addresses skip loopback and container bridges", () => {
    const v4 = (address: string, internal = false) => [{ address, internal, family: "IPv4" as const, netmask: "", mac: "", cidr: null }];
    expect(reachableAddresses("0.0.0.0", { lo: v4("127.0.0.1", true), docker0: v4("172.17.0.1"), en0: v4("192.168.1.5"), utun3: v4("100.101.1.2") })).toEqual([
      { address: "192.168.1.5", kind: "local network" },
      { address: "100.101.1.2", kind: "Tailscale" },
    ]);
    expect(new URL(connectionLink("::1", 1, "t", "my mill")).searchParams.get("name")).toBe("my mill");
  });

  test("controller commands are spotted, comments are not", () => {
    expect(forbiddenLine(["$H", "G21 (what? ~ok!)", "M3 S1000 ; go!"])).toBeNull();
    for (const l of ["$X", " $J=G91 X1", "G1 X1 !", "G1\x18"]) expect(forbiddenLine(["G21", l])).toContain("line 2");
  });

  test("service files quote paths with spaces and specials", () => {
    const spec = { command: ["/Users/a b/fab-mill", "serve", "--name", 'R&D "50%" $x'], env: { PATH: "/bin" }, logFile: "/tmp/l" };
    expect(systemdUnit(spec)).toContain('ExecStart="/Users/a b/fab-mill" "serve" "--name" "R&D \\"50%%\\" $$x"');
    const plist = launchdPlist(spec);
    expect(plist).toContain("<string>R&amp;D &quot;50%&quot; $x</string>");
    if (process.platform === "darwin") {
      const r = Bun.spawnSync(["plutil", "-convert", "json", "-o", "-", "-"], { stdin: Buffer.from(plist) });
      expect((JSON.parse(r.stdout.toString()) as { ProgramArguments: string[] }).ProgramArguments).toEqual(spec.command);
    }
  });
});
