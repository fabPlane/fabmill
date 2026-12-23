/**
 * HTTP API of the job server. Every route needs a bearer token, except /v1/health and, on a
 * discoverable server, asking to connect (see pairing.ts):
 *
 *   GET  /v1/server               machine, live position, active job
 *   GET  /v1/jobs, /v1/jobs/:id
 *   POST /v1/jobs                 multipart: files[], name?, clientJobId?
 *   POST /v1/jobs/:id/cancel      client or operator
 *   POST /v1/jobs/:id/pause       client or operator
 *   POST /v1/jobs/:id/resume      operator; also the client when jobs are not held
 *   POST /v1/jobs/:id/release     operator; also the client when jobs are not held
 *   POST /v1/pair                 no token: ask to connect; GET /v1/pair/:id collects the answer
 *   GET  /v1/pairings             operator: requests that are waiting
 *   POST /v1/pairings/:code/:do   operator: approve or deny
 *
 * There is deliberately no jogging, homing, raw G-code line or machine selection here: a client can
 * hand in a job, watch it and stop it.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { Hono, type Context } from "hono";
import { logger, ToolError, toToolError } from "@fab-mill/core";
import { ERROR_STATUS } from "@fab-mill/bridge";
import type { RawFile } from "@fab-mill/pipeline";
import type { ServerConfig } from "./config";
import type { Machine } from "./machine";
import type { PairingRequest, PairingRequests } from "./pairing";
import type { PairingReply, ServerInfo } from "./protocol";
import type { JobQueue } from "./queue";

export const MAX_UPLOAD_BYTES = 64 * 1024 * 1024;
const MAX_FILES = 100;

export interface ServerAppOptions {
  id: string;
  name: string;
  version: string;
  holdJobs: boolean;
  queue: JobQueue;
  machine: Machine;
  /** Present when other computers may ask to connect. */
  pairings?: PairingRequests;
  tokens: () => Pick<ServerConfig, "clientToken" | "operatorToken">;
}

type Role = "client" | "operator";
type Env = { Variables: { role: Role } };

const digest = (s: string) => createHash("sha256").update(s).digest();
const same = (a: string, b: string) => timingSafeEqual(digest(a), digest(b));

export function createServerApp(o: ServerAppOptions): Hono<Env> {
  const app = new Hono<Env>();
  const startedAt = new Date().toISOString();

  app.use("*", async (c, next) => {
    // Browsers always send Origin on cross-site requests; no web page is a client of this API.
    if (c.req.header("origin")) return fail(c, 403, "precondition", "requests from web pages are refused");
    if (c.req.path === "/v1/health") return next();
    if (o.pairings && /^\/v1\/pair(\/[\w-]+)?$/.test(c.req.path)) return next();
    const given = /^Bearer\s+(\S+)$/i.exec(c.req.header("authorization") ?? "")?.[1] ?? "";
    const t = o.tokens();
    if (same(given, t.operatorToken)) c.set("role", "operator");
    else if (same(given, t.clientToken)) c.set("role", "client");
    else return fail(c, 401, "precondition", "missing or wrong token");
    await next();
  });

  app.get("/v1/health", (c) => c.json({ ok: true, name: "fab-mill-server", version: o.version }));

  app.get("/v1/server", (c) => {
    const s = o.machine.status;
    const info: ServerInfo = {
      id: o.id,
      name: o.name,
      version: o.version,
      startedAt,
      machine: {
        label: o.machine.label,
        kind: "simulator",
        preset: o.machine.spec.preset,
        connected: o.machine.connected,
        state: s?.state ?? "disconnected",
        ...(s ? { mpos: s.mpos, wpos: s.wpos, feed: s.feed, spindleRpm: s.spindleRpm } : {}),
        ...(s?.tool !== undefined ? { tool: s.tool } : {}),
        ...(s?.alarm ? { alarm: s.alarm } : {}),
      },
      holdJobs: o.holdJobs,
      activeJobId: o.queue.activeJobId,
    };
    return c.json(info);
  });

  app.get("/v1/jobs", (c) => c.json({ jobs: o.queue.list() }));
  app.get("/v1/jobs/:id", (c) => c.json({ job: o.queue.get(c.req.param("id")) }));

  app.post("/v1/jobs", async (c) => {
    const form = await c.req.formData().catch(() => null);
    if (!form) throw new ToolError("invalid_args", "send the files as multipart/form-data");
    const files: RawFile[] = [];
    for (const v of form.getAll("files")) {
      if (typeof v === "string") continue;
      files.push({ name: v.name.split(/[\\/]/).pop()!.slice(0, 200), data: new Uint8Array(await v.arrayBuffer()) });
    }
    if (files.length > MAX_FILES) throw new ToolError("invalid_args", `at most ${MAX_FILES} files per job`);
    const text = (k: string) => {
      const v = form.get(k);
      return typeof v === "string" && v ? v : undefined;
    };
    const clientJobId = text("clientJobId");
    if (clientJobId && !/^[\w-]{8,64}$/.test(clientJobId)) throw new ToolError("invalid_args", "bad clientJobId");
    const name = text("name");
    const job = o.queue.submit(files, { ...(name ? { name } : {}), ...(clientJobId ? { clientJobId } : {}) });
    return c.json({ job }, 201);
  });

  const pairings = o.pairings;
  if (pairings) {
    const reply = (r: PairingRequest): PairingReply => ({
      id: r.id,
      code: r.code,
      state: r.state,
      expiresAt: new Date(r.expires).toISOString(),
      ...(r.token ? { token: r.token, name: o.name } : {}),
    });
    app.post("/v1/pair", (c) => c.json(reply(pairings.ask((c.req.query("client") ?? "").slice(0, 200))), 201));
    app.get("/v1/pair/:id", (c) => c.json(reply(pairings.get(c.req.param("id"), o.tokens().clientToken))));
  }
  const operatorOnly = (c: Context<Env>) =>
    c.get("role") === "operator" ? null : fail(c, 403, "precondition", "only someone on the mill's computer can do this");
  const noPairing = (c: Context) => fail(c, 409, "precondition", "this server does not take connection requests; start it with --discoverable");
  app.get("/v1/pairings", (c) =>
    operatorOnly(c) ?? (pairings ? c.json({ requests: pairings.pending().map((r) => ({ code: r.code, client: r.client })) }) : noPairing(c)),
  );
  app.post("/v1/pairings/:code/:decision{approve|deny}", (c) => {
    const no = operatorOnly(c);
    if (no) return no;
    if (!pairings) return noPairing(c);
    const r = pairings.decide(c.req.param("code"), c.req.param("decision") === "approve" ? "approved" : "denied", o.tokens().clientToken);
    return c.json({ client: r.client, state: r.state });
  });

  const act = (action: string, run: (id: string) => unknown, startsMotion: boolean) =>
    app.post(`/v1/jobs/:id/${action}`, async (c) => {
      if (startsMotion && o.holdJobs && c.get("role") !== "operator")
        return fail(c, 403, "precondition", `only someone at the machine can ${action} a job here: run "fab-mill ${action} ${c.req.param("id")}" on ${o.name}`);
      return c.json({ job: await run(c.req.param("id")) });
    });
  act("cancel", (id) => o.queue.cancel(id), false);
  act("pause", (id) => o.queue.pause(id), false);
  act("resume", (id) => o.queue.resume(id), true);
  act("release", (id) => o.queue.release(id), true);

  app.notFound((c) => fail(c, 404, "not_found", `no route ${c.req.method} ${c.req.path}`));
  app.onError((err, c) => {
    const te = toToolError(err);
    if (te.code === "internal") logger.error("server: internal error", { message: te.message });
    return fail(c, ERROR_STATUS[te.code], te.code, te.message);
  });
  return app;
}

function fail(c: Context, status: 400 | 401 | 403 | 404 | 409 | 500 | 503, code: string, message: string) {
  return c.json({ error: { code, message } }, status);
}
