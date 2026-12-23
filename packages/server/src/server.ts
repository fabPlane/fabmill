/** Job server assembly: config + machine + queue behind Bun.serve. */
import { ensureConfig, reachableAddresses, tokenReader, type ServerConfig } from "./config";
import { announce } from "./discovery";
import { createServerApp, MAX_UPLOAD_BYTES } from "./http";
import { Machine, type MachineSpec } from "./machine";
import { PairingRequests } from "./pairing";
import { prepareInChild, type Prepare } from "./prepare";
import { JobQueue } from "./queue";

export interface StartServerOptions {
  stateDir: string;
  version: string;
  machine: MachineSpec;
  holdJobs?: boolean;
  /** Announce the server on the local network and let other computers ask to connect. */
  discoverable?: boolean;
  host?: string;
  port?: number;
  name?: string;
  prepare?: Prepare;
}

export interface RunningServer {
  config: ServerConfig;
  port: number;
  queue: JobQueue;
  machine: Machine;
  stop(): Promise<void>;
}

export async function startServer(o: StartServerOptions): Promise<RunningServer> {
  const config = ensureConfig(o.stateDir, {
    ...(o.host !== undefined ? { host: o.host } : {}),
    ...(o.port !== undefined ? { port: o.port } : {}),
    ...(o.name !== undefined ? { name: o.name } : {}),
  });
  const holdJobs = o.holdJobs ?? false;
  const machine = new Machine(o.machine);
  // Bind before touching the job records: a second server on the same port must fail here.
  let app: ReturnType<typeof createServerApp> | null = null;
  const server = Bun.serve({
    hostname: config.host,
    port: config.port,
    maxRequestBodySize: MAX_UPLOAD_BYTES,
    fetch: (req) => app?.fetch(req) ?? new Response("starting", { status: 503 }),
  });
  try {
    const queue = new JobQueue({ dir: o.stateDir, machine, prepare: o.prepare ?? prepareInChild(), holdJobs });
    app = createServerApp({ id: config.id, ...(o.discoverable ? { pairings: new PairingRequests() } : {}), name: config.name, version: o.version, holdJobs, queue, machine, tokens: tokenReader(o.stateDir) });
    await machine.connect();
    const loopback = reachableAddresses(config.host).every((a) => a.kind === "this computer only");
    const unannounce = o.discoverable && !loopback ? announce({ id: config.id, name: config.name, version: o.version, port: server.port! }) : null;
    let stopped: Promise<void> | null = null;
    return {
      config,
      port: server.port!,
      queue,
      machine,
      stop: () =>
        (stopped ??= (async () => {
          await Promise.all([unannounce?.(), queue.close()]);
          await machine.close();
          await server.stop(true);
        })()),
    };
  } catch (e) {
    await server.stop(true);
    throw e;
  }
}
