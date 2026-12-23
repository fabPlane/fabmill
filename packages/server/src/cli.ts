/** `fab-mill serve | service | link | status | jobs | submit | release | resume | pause | cancel`. */
import { readFile, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";
import {
  connectionLink,
  DEFAULT_SERVER_HOST,
  ensureConfig,
  newToken,
  reachableAddresses,
  readConfig,
  serverStateDir,
  type ServerConfig,
} from "./config";
import { parseMachine } from "./machine";
import { PREPARE_COMMAND, runPrepareCommand } from "./prepare";
import type { ServerInfo, ServerJob } from "./protocol";
import { startServer } from "./server";
import { installService, serviceCommand, serviceEnv, uninstallService } from "./service";

export const SERVER_USAGE = `Job server (accept jobs from fabDesk on another computer; simulator only for now):
  fab-mill serve [--host ${DEFAULT_SERVER_HOST}] [--port 4330] [--name <name>] [--hold] [--discoverable]
                 [--machine simulator:fabmill-v1] [--sim-speed 20]
  fab-mill service install [same options as serve]     run it in the background, now and after a restart
  fab-mill service uninstall
  fab-mill link [--reset]                              connection link for fabDesk (--reset revokes the old one)
  fab-mill pair [<code>] [--deny]                      list or answer connection requests (needs --discoverable)
  fab-mill status [--json]                             server, machine and jobs
  fab-mill submit <job.gcode | board.zip | gerbers…>   add a job from this computer
  fab-mill release | pause | resume | cancel <job id>`;

const COMMANDS = new Set(["serve", "service", "link", "pair", "status", "submit", "release", "pause", "resume", "cancel", PREPARE_COMMAND, "help", "--help"]);
export const isServerCommand = (arg: string | undefined): boolean => arg !== undefined && COMMANDS.has(arg);

const SERVE_OPTIONS = {
  host: { type: "string" },
  port: { type: "string", short: "p" },
  name: { type: "string" },
  hold: { type: "boolean" },
  discoverable: { type: "boolean" },
  machine: { type: "string" },
  "sim-speed": { type: "string" },
} as const;

export function parseServeArgs(argv: string[]) {
  const { values } = parseArgs({ args: argv, strict: true, options: SERVE_OPTIONS });
  const port = values.port === undefined ? undefined : Number(values.port);
  if (port !== undefined && (!Number.isInteger(port) || port < 0 || port > 65535)) throw new Error(`invalid port "${values.port}"`);
  return {
    ...(values.host !== undefined ? { host: values.host } : {}),
    ...(port !== undefined ? { port } : {}),
    ...(values.name !== undefined ? { name: values.name } : {}),
    holdJobs: values.hold ?? false,
    discoverable: values.discoverable ?? false,
    machine: parseMachine(values.machine ?? "simulator:fabmill-v1", Number(values["sim-speed"] ?? 20)),
  };
}

/** The announcement reaches the local network only, so it is no use on a loopback or Tailscale address. */
export function assertDiscoverable(host: string): void {
  const [a] = reachableAddresses(host);
  if (a?.kind !== "local network" && host !== DEFAULT_SERVER_HOST && host !== "::")
    throw new Error(`--discoverable needs the local network, but the server listens on ${host} only; use --host ${DEFAULT_SERVER_HOST}`);
}

export function linkText(c: ServerConfig, port = c.port): string {
  const list = reachableAddresses(c.host);
  return [
    `Connection link${list.length > 1 ? "s (use the one for the network fabDesk is on)" : ""}:`,
    ...list.map((a) => `  ${connectionLink(a.address, port, c.clientToken, c.name)}\n    ${a.kind}`),
    "Paste it into fabDesk: Settings → Add-ons → Remote mill. Anyone with the link can send jobs, so treat it like a password.",
  ].join("\n");
}

/** Talk to the server on this computer with the operator token. */
async function local<T>(dir: string, path: string, init: RequestInit = {}): Promise<T> {
  const c = readConfig(dir);
  if (!c) throw new Error('no server has been set up here: run "fab-mill serve" or "fab-mill service install"');
  const host = c.host === "0.0.0.0" ? "127.0.0.1" : c.host === "::" ? "[::1]" : c.host.includes(":") ? `[${c.host}]` : c.host;
  let res: Response;
  try {
    res = await fetch(`http://${host}:${c.port}${path}`, { ...init, headers: { authorization: `Bearer ${c.operatorToken}` }, redirect: "error" });
  } catch {
    throw new Error(`the job server is not answering at ${host}:${c.port}`);
  }
  const body = (await res.json()) as T & { error?: { message: string } };
  if (!res.ok) throw new Error(body.error?.message ?? `HTTP ${res.status}`);
  return body;
}

export function describeJob(j: ServerJob): string {
  const pct = j.state === "running" || j.state === "paused" ? ` ${Math.floor(j.progress * 100)}%` : "";
  const why = j.error ?? j.note;
  return `${j.id}  ${j.state}${pct}  ${j.name}${why ? `  (${why})` : ""}`;
}

export async function runServerCli(argv: string[], o: { version: string }): Promise<void> {
  const [cmd, ...rest] = argv;
  const dir = serverStateDir();
  switch (cmd) {
    case PREPARE_COMMAND:
      return runPrepareCommand(rest[0]!);
    case "serve": {
      const p = parseServeArgs(rest);
      if (p.discoverable) assertDiscoverable(p.host ?? readConfig(dir)?.host ?? DEFAULT_SERVER_HOST);
      const running = await startServer({ stateDir: dir, version: o.version, ...p });
      console.log(`fab_mill job server "${running.config.name}" listening on ${running.config.host}:${running.port}`);
      console.log(`  machine: ${running.machine.label}`);
      // Service logs must not collect the token.
      console.log(process.stdout.isTTY ? linkText(running.config, running.port) : '  run "fab-mill link" for the connection link');
      await new Promise<void>((resolve, reject) => {
        const stop = () => void running.stop().then(resolve, reject);
        process.once("SIGINT", stop);
        process.once("SIGTERM", stop);
      });
      return;
    }
    case "service": {
      const [action, ...flags] = rest;
      if (action === "uninstall") {
        await uninstallService();
        console.log("The background service is removed. Jobs and settings are still in " + dir);
        return;
      }
      if (action !== "install") throw new Error("usage: fab-mill service install|uninstall");
      const p = parseServeArgs(flags); // reject bad options now, not in a restart loop
      if (p.discoverable) assertDiscoverable(p.host ?? readConfig(dir)?.host ?? DEFAULT_SERVER_HOST);
      const config = ensureConfig(dir, {
        ...(p.host !== undefined ? { host: p.host } : {}),
        ...(p.port !== undefined ? { port: p.port } : {}),
        ...(p.name !== undefined ? { name: p.name } : {}),
      });
      if (config.port === 0) throw new Error("a service needs a fixed port");
      const logFile = join(dir, "server.log");
      const notes = await installService({ command: [...serviceCommand(), "serve", ...flags], env: serviceEnv(), logFile });
      let info: ServerInfo | null = null;
      for (let i = 0; i < 40 && !info; i++) {
        await Bun.sleep(250);
        info = await local<ServerInfo>(dir, "/v1/server").catch(() => null);
      }
      if (!info)
        throw new Error(`the service was installed but does not answer on port ${config.port}; see ${process.platform === "darwin" ? logFile : "journalctl --user -u fab-mill"}`);
      console.log(`Job server "${info.name}" is running. Machine: ${info.machine.label}`);
      for (const n of notes) console.log(n);
      if (p.discoverable) console.log('fabDesk can find it on the local network. To let a computer in: fab-mill pair <the code fabDesk shows>');
      console.log(linkText(config));
      return;
    }
    case "link": {
      const { values } = parseArgs({ args: rest, strict: true, options: { reset: { type: "boolean" } } });
      const c = values.reset ? ensureConfig(dir, { clientToken: newToken() }) : readConfig(dir);
      if (!c) throw new Error('no server has been set up here: run "fab-mill serve" or "fab-mill service install"');
      console.log(linkText(c));
      return;
    }
    case "pair": {
      const { values, positionals } = parseArgs({ args: rest, strict: true, allowPositionals: true, options: { deny: { type: "boolean" } } });
      const code = positionals.join("").replace(/\D/g, "");
      if (!code) {
        const { requests } = await local<{ requests: { code: string; client: string }[] }>(dir, "/v1/pairings");
        console.log(requests.length ? requests.map((r) => `${r.code}  ${r.client}`).join("\n") : "no computer is asking to connect");
        return;
      }
      const r = await local<{ client: string; state: string }>(dir, `/v1/pairings/${code}/${values.deny ? "deny" : "approve"}`, { method: "POST" });
      console.log(`${r.client}: ${r.state}`);
      return;
    }
    case "status": {
      const { values } = parseArgs({ args: rest, strict: true, options: { json: { type: "boolean" } } });
      const [server, { jobs }] = await Promise.all([local<ServerInfo>(dir, "/v1/server"), local<{ jobs: ServerJob[] }>(dir, "/v1/jobs")]);
      if (values.json) console.log(JSON.stringify({ server, jobs }, null, 2));
      else {
        console.log(`${server.name}: ${server.machine.label}, ${server.machine.state}${server.holdJobs ? ", new jobs are held" : ""}`);
        console.log(jobs.length ? jobs.slice(0, 20).map(describeJob).join("\n") : "no jobs");
      }
      return;
    }
    case "submit": {
      if (rest.length === 0) throw new Error("usage: fab-mill submit <job.gcode | board.zip | gerber files…>");
      const form = new FormData();
      for (const p of rest) {
        if (!(await stat(p)).isFile()) throw new Error(`${p} is not a file`);
        form.append("files", new File([await readFile(p)], basename(p)));
      }
      console.log(describeJob((await local<{ job: ServerJob }>(dir, "/v1/jobs", { method: "POST", body: form })).job));
      return;
    }
    case "release":
    case "pause":
    case "resume":
    case "cancel": {
      if (!rest[0]) throw new Error(`usage: fab-mill ${cmd} <job id>`);
      console.log(describeJob((await local<{ job: ServerJob }>(dir, `/v1/jobs/${encodeURIComponent(rest[0])}/${cmd}`, { method: "POST" })).job));
      return;
    }
    default:
      console.log(`Web app on this computer:\n  fab-mill [--port 4320] [--samples <dir>]\n\n${SERVER_USAGE}`);
  }
}
