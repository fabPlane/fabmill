/**
 * Bridge assembly: SessionManager + JobRunner + EventBus + ToolRegistry behind the hono app, and
 * the Bun.serve / stdio entry points the CLI calls. stdout is reserved for the single ready line
 * (HTTP mode) or the MCP stream (stdio mode); all logging goes to stderr.
 */
import { readFile } from "node:fs/promises";
import { DriverRegistry, EventBus, JobRunner, logger, type ToolRegistry } from "@fab-mill/core";
import { MachineEventSchema, type MachineEvent } from "@fab-mill/protocol";
import { listPresets } from "@fab-mill/simulator";
import type { Hono } from "hono";
import { resolveBridgeConfig } from "./config";
import { createHttpApp, type BridgeEnv } from "./http";
import { serveStdioMcp } from "./mcp";
import { createDefaultRegistry } from "./registry";
import type { BridgeServices, PresetSummary } from "./services";
import { SessionManager, type TransportFactory } from "./sessions";
import { createToolRegistry } from "./tools";

export interface BridgeOptions {
  registry?: DriverRegistry;
  /** Bearer token; defaults to FAB_MILL_TOKEN. Pass null to disable even if the env sets it. */
  token?: string | null;
  transportFactory?: TransportFactory;
  /** machine.status coalescing window (default 33 ms). */
  statusCoalesceMs?: number;
  sseKeepAliveMs?: number;
  connectTimeoutMs?: number;
  readFile?: (path: string) => Promise<string>;
}

export interface Bridge {
  app: Hono<BridgeEnv>;
  services: BridgeServices;
  tools: ToolRegistry<BridgeServices>;
  bus: EventBus<MachineEvent>;
  jobs: JobRunner;
  sessions: SessionManager;
  registry: DriverRegistry;
  close(): Promise<void>;
}

function presetSummaries(): PresetSummary[] {
  return listPresets().map((p) => ({
    id: p.id,
    name: p.name,
    vendor: p.vendor,
    travel: p.travel,
    hasAtc: p.atc.enabled,
    toolSlots: p.atc.slots.length,
  }));
}

export function createBridge(opts: BridgeOptions = {}): Bridge {
  const registry = opts.registry ?? createDefaultRegistry();
  const token =
    opts.token === null ? undefined : (opts.token ?? resolveBridgeConfig({}).token ?? undefined);
  const bus = new EventBus<MachineEvent>({
    schema: MachineEventSchema,
    bufferSize: 500,
    coalesce: { topics: ["machine.status"], windowMs: opts.statusCoalesceMs ?? 33 },
  });
  const jobs = new JobRunner({ machine: 1 });
  const sessions = new SessionManager({
    registry,
    publish: (e) => bus.publish(e),
    ...(opts.transportFactory ? { transportFactory: opts.transportFactory } : {}),
    ...(opts.connectTimeoutMs !== undefined ? { connectTimeoutMs: opts.connectTimeoutMs } : {}),
  });
  const services: BridgeServices = {
    sessions,
    jobs,
    bus,
    drivers: { list: () => registry.list() },
    presets: { list: presetSummaries },
    readFile: opts.readFile ?? ((path) => readFile(path, "utf8")),
  };
  const tools = createToolRegistry(services);
  const sseStreams = new Set<() => void>();
  const app = createHttpApp({
    tools,
    services,
    bus,
    sessionCount: () => sessions.size,
    sseStreams,
    ...(token ? { token } : {}),
    ...(opts.sseKeepAliveMs !== undefined ? { keepAliveMs: opts.sseKeepAliveMs } : {}),
  });

  let closed = false;
  return {
    app,
    services,
    tools,
    bus,
    jobs,
    sessions,
    registry,
    async close() {
      if (closed) return;
      closed = true;
      for (const job of jobs.list()) {
        if (job.phase === "queued" || job.phase === "running") jobs.cancel(job.id);
      }
      await sessions.closeAll();
      bus.flush();
      for (const close of [...sseStreams]) close();
      bus.close();
    },
  };
}

export interface StartBridgeOptions extends BridgeOptions {
  hostname?: string;
  /** 0 = ephemeral. Defaults to FAB_MILL_BRIDGE_PORT, then 4040. */
  port?: number;
}

export interface RunningBridge {
  url: string;
  port: number;
  hostname: string;
  bridge: Bridge;
  stop(): Promise<void>;
}

export function startBridge(opts: StartBridgeOptions = {}): RunningBridge {
  const cfg = resolveBridgeConfig({
    ...(opts.hostname !== undefined ? { hostname: opts.hostname } : {}),
    ...(opts.port !== undefined ? { port: opts.port } : {}),
  });
  const bridge = createBridge(opts);
  const server = Bun.serve({
    hostname: cfg.hostname,
    port: cfg.port,
    idleTimeout: 120,
    fetch(req, srv) {
      const remoteAddress = srv.requestIP(req)?.address;
      return bridge.app.fetch(req, remoteAddress !== undefined ? { remoteAddress } : {});
    },
  });
  const port = server.port ?? cfg.port;
  const host = cfg.hostname.includes(":") ? `[${cfg.hostname}]` : cfg.hostname;
  const url = `http://${host}:${port}`;
  logger.info("bridge: listening", { url });
  let stopped = false;
  return {
    url,
    port,
    hostname: cfg.hostname,
    bridge,
    async stop() {
      if (stopped) return;
      stopped = true;
      await bridge.close();
      await server.stop(true);
    },
  };
}

export interface RunBridgeCliOptions extends BridgeOptions {
  port?: number;
  hostname?: string;
  /** MCP over stdio instead of HTTP (stdout carries MCP only). */
  stdio?: boolean;
  /** Install SIGINT/SIGTERM handlers (default true). */
  handleSignals?: boolean;
  /** Where the ready line goes (default process.stdout). */
  out?: (line: string) => void;
}

export interface BridgeCliHandle {
  /** Present in HTTP mode. */
  url?: string;
  stop(): Promise<void>;
  /** Resolves when the bridge has stopped (signal, stdin closed or stop()). */
  closed: Promise<void>;
}

/** Serve the bridge's tools as MCP over stdio. */
export async function runStdioMcp(opts: BridgeOptions = {}): Promise<BridgeCliHandle> {
  const bridge = createBridge(opts);
  let resolveClosed!: () => void;
  const closed = new Promise<void>((r) => (resolveClosed = r));
  let stopping = false;
  const stop = async () => {
    if (stopping) return closed;
    stopping = true;
    await mcp.close().catch(() => {});
    await bridge.close();
    resolveClosed();
  };
  const mcp = await serveStdioMcp(bridge.tools, { onClose: () => void stop() });
  process.stdin.once("end", () => void stop());
  return { stop, closed };
}

/** Entry point for `fab-mill bridge [--port N] [--host H] [--stdio]`. */
export async function runBridgeCli(opts: RunBridgeCliOptions = {}): Promise<BridgeCliHandle> {
  const handle: BridgeCliHandle = opts.stdio ? await runStdioMcp(opts) : startHttp(opts);
  if (opts.handleSignals ?? true) {
    const onSignal = () => {
      void handle.stop().then(() => process.exit(0));
    };
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
  }
  return handle;
}

function startHttp(opts: RunBridgeCliOptions): BridgeCliHandle {
  const running = startBridge(opts);
  const line = `fab-mill-bridge listening on ${running.url}`;
  (opts.out ?? ((l: string) => process.stdout.write(l + "\n")))(line);
  let resolveClosed!: () => void;
  const closed = new Promise<void>((r) => (resolveClosed = r));
  return {
    url: running.url,
    closed,
    async stop() {
      await running.stop();
      resolveClosed();
    },
  };
}
