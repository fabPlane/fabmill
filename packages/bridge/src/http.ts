/**
 * Hono HTTP surface of the bridge: /health, /tools, POST /tools/:name, /sessions, /jobs/:id,
 * /events (SSE) and /mcp. The caller's peer address arrives through the hono env
 * (`remoteAddress`, set by startBridge from Bun's requestIP); non-loopback peers are remote and
 * cannot call localOnly tools. A bearer token, when configured, guards everything but /health.
 */
import { Hono, type Context } from "hono";
import { logger, ToolError, toToolError, type EventBus, type ToolRegistry } from "@fab-mill/core";
import type { Health, MachineEvent, ToolErrorCode } from "@fab-mill/protocol";
import { BRIDGE_VERSION, isAllowedOrigin, isLoopbackAddress } from "./config";
import { handleMcpHttpRequest } from "./mcp";
import type { BridgeServices } from "./services";
import { sseResponse } from "./sse";

export interface BridgeEnv {
  Bindings: { remoteAddress?: string };
}

export const ERROR_STATUS: Record<ToolErrorCode, 400 | 404 | 409 | 503 | 500> = {
  invalid_args: 400,
  not_found: 404,
  precondition: 409,
  cancelled: 409,
  unavailable: 503,
  internal: 500,
};

export interface HttpAppOptions {
  tools: ToolRegistry<BridgeServices>;
  services: BridgeServices;
  bus: EventBus<MachineEvent>;
  token?: string;
  sessionCount: () => number;
  sseStreams: Set<() => void>;
  keepAliveMs?: number;
}

/**
 * In-process requests (app.request in tests) carry no address and count as local; startBridge
 * always supplies the real peer address.
 */
export function isRemote(c: Context<BridgeEnv>): boolean {
  const addr = (c.env as BridgeEnv["Bindings"] | undefined)?.remoteAddress;
  return addr !== undefined && !isLoopbackAddress(addr);
}

function errorJson(c: Context<BridgeEnv>, err: unknown) {
  const te = toToolError(err);
  if (te.code === "internal") logger.error("bridge: internal error", { message: te.message });
  return c.json({ ok: false as const, error: te.toPayload() }, ERROR_STATUS[te.code]);
}

function tokenMatches(given: string | undefined, expected: string): boolean {
  if (given === undefined) return false;
  const a = new TextEncoder().encode(given);
  const b = new TextEncoder().encode(expected);
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

export function createHttpApp(opts: HttpAppOptions): Hono<BridgeEnv> {
  const app = new Hono<BridgeEnv>();

  app.use("*", async (c, next) => {
    if (!isAllowedOrigin(c.req.header("origin"))) {
      return c.json(
        { ok: false as const, error: { code: "precondition" as const, message: "cross-origin request refused" } },
        403,
      );
    }
    if (opts.token && c.req.path !== "/health") {
      const auth = c.req.header("authorization");
      const bearer = auth?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim() ?? c.req.query("token");
      if (!tokenMatches(bearer, opts.token)) {
        c.header("www-authenticate", 'Bearer realm="fab-mill-bridge"');
        return c.json(
          { ok: false as const, error: { code: "precondition" as const, message: "missing or invalid bearer token" } },
          401,
        );
      }
    }
    await next();
  });

  app.get("/health", (c) => {
    const body: Health = {
      ok: true,
      name: "fab-mill-bridge",
      version: BRIDGE_VERSION,
      sessions: opts.sessionCount(),
    };
    return c.json(body);
  });

  app.get("/tools", (c) => c.json({ tools: opts.tools.describe() }));

  app.post("/tools/:name", async (c) => {
    const name = c.req.param("name");
    let input: unknown = {};
    try {
      opts.tools.get(name);
      const text = await c.req.text();
      if (text.trim() !== "") {
        try {
          input = JSON.parse(text);
        } catch {
          return errorJson(c, new ToolError("invalid_args", "body is not valid JSON"));
        }
      }
      const result = await opts.tools.call(name, input, {
        remote: isRemote(c),
        signal: c.req.raw.signal,
      });
      return c.json({ ok: true as const, result: result ?? null });
    } catch (err) {
      return errorJson(c, err);
    }
  });

  app.get("/sessions", (c) => c.json({ sessions: opts.services.sessions.list() }));

  app.get("/jobs/:id", (c) => {
    const job = opts.services.jobs.get(c.req.param("id"));
    if (!job) return errorJson(c, new ToolError("not_found", `unknown job "${c.req.param("id")}"`));
    return c.json(job);
  });

  app.get("/events", (c) => {
    const rawLast = c.req.header("last-event-id") ?? c.req.query("lastEventId");
    const last = rawLast !== undefined && /^\d+$/.test(rawLast) ? Number(rawLast) : undefined;
    const sessionId = c.req.query("sessionId");
    const types = c.req.query("types")?.split(",").map((t) => t.trim()).filter(Boolean);
    const filter =
      sessionId || (types && types.length > 0)
        ? (e: MachineEvent) =>
            (!sessionId || e.sessionId === sessionId) && (!types || types.length === 0 || types.includes(e.type))
        : undefined;
    return sseResponse({
      bus: opts.bus,
      ...(last !== undefined ? { lastEventId: last } : {}),
      ...(filter ? { filter } : {}),
      signal: c.req.raw.signal,
      registry: opts.sseStreams,
      ...(opts.keepAliveMs !== undefined ? { keepAliveMs: opts.keepAliveMs } : {}),
    });
  });

  app.post("/mcp", (c) => handleMcpHttpRequest(c.req.raw, opts.tools, { remote: isRemote(c) }));
  app.on(["GET", "DELETE"], "/mcp", (c) =>
    c.json(
      { jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed (stateless MCP: POST only)" }, id: null },
      405,
    ),
  );

  app.notFound((c) => errorJson(c, new ToolError("not_found", `no route ${c.req.method} ${c.req.path}`)));
  app.onError((err, c) => errorJson(c, err));
  return app;
}
