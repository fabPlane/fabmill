/**
 * Job server state on disk, readable only by the user running it:
 *
 *   ~/.fab-mill/server/server.json   id, name, port and the two tokens
 *   ~/.fab-mill/server/jobs/<id>/    job.json + program.gcode
 *
 * The client token goes into the connection link. The operator token never leaves this computer:
 * it proves that a command such as `fab-mill release` was typed here.
 */
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir, hostname, networkInterfaces } from "node:os";
import { join } from "node:path";
import { z } from "zod/v4";

export const DEFAULT_SERVER_PORT = 4330;
export const DEFAULT_SERVER_HOST = "0.0.0.0";

const Token = z.string().regex(/^[A-Za-z0-9_-]{32,}$/);
export const ServerConfigSchema = z.object({
  /** Tells servers apart on a network; not a secret. Missing in files from v0.2.0. */
  id: z.string().regex(/^[0-9a-f]{16}$/).default(() => randomBytes(8).toString("hex")),
  name: z.string().min(1).max(80),
  host: z.string(),
  port: z.number().int().min(0).max(65535),
  clientToken: Token,
  operatorToken: Token,
});
export type ServerConfig = z.infer<typeof ServerConfigSchema>;

type Env = Record<string, string | undefined>;

export function serverStateDir(env: Env = process.env): string {
  return env.FAB_MILL_STATE_DIR || join(env.FAB_MILL_HOME || join(homedir(), ".fab-mill"), "server");
}

export const newToken = (): string => randomBytes(32).toString("base64url");

const configPath = (dir: string) => join(dir, "server.json");

export function writePrivate(path: string, text: string): void {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  renameSync(tmp, path);
}

export function readConfig(dir: string): ServerConfig | null {
  if (!existsSync(configPath(dir))) return null;
  return ServerConfigSchema.parse(JSON.parse(readFileSync(configPath(dir), "utf8")));
}

/** Load the config, creating it (with fresh tokens) on first use, and apply `changes`. */
export function ensureConfig(dir: string, changes: Partial<ServerConfig> = {}): ServerConfig {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const old = readConfig(dir);
  const next: ServerConfig = ServerConfigSchema.parse({
    name: hostname().replace(/\.local$/, "") || "fab-mill",
    host: DEFAULT_SERVER_HOST,
    port: DEFAULT_SERVER_PORT,
    clientToken: newToken(),
    operatorToken: newToken(),
    ...old,
    ...changes,
  });
  // Compare with the file, not with `old`: reading an older file fills in new fields.
  const text = JSON.stringify(next, null, 2) + "\n";
  if (!old || readFileSync(configPath(dir), "utf8") !== text) writePrivate(configPath(dir), text);
  return next;
}

/** Tokens as currently on disk, so `fab-mill link --reset` applies to a running server at once. */
export function tokenReader(dir: string): () => Pick<ServerConfig, "clientToken" | "operatorToken"> {
  let cached = readConfig(dir);
  let mtime = 0;
  return () => {
    const m = statSync(configPath(dir)).mtimeMs;
    if (m !== mtime || !cached) {
      cached = readConfig(dir);
      mtime = m;
    }
    return cached!;
  };
}

const bracket = (h: string) => (h.includes(":") ? `[${h}]` : h);

export function connectionLink(host: string, port: number, token: string, name: string): string {
  return `fabmill://${bracket(host)}:${port}?token=${token}&name=${encodeURIComponent(name)}`;
}

export interface ReachableAddress {
  address: string;
  kind: "local network" | "Tailscale" | "this computer only";
}

/** IPv4 addresses other computers could use to reach a server bound to `host`. */
export function reachableAddresses(
  host: string,
  interfaces: ReturnType<typeof networkInterfaces> = networkInterfaces(),
): ReachableAddress[] {
  const kindOf = (a: string): ReachableAddress["kind"] => {
    if (a === "localhost" || a === "::1" || a.startsWith("127.")) return "this computer only";
    const m = /^100\.(\d+)\./.exec(a);
    return m && Number(m[1]) >= 64 && Number(m[1]) <= 127 ? "Tailscale" : "local network";
  };
  if (host !== "0.0.0.0" && host !== "::") return [{ address: host, kind: kindOf(host) }];
  const out: ReachableAddress[] = [];
  for (const [name, list] of Object.entries(interfaces)) {
    // Container and VM bridges are not reachable from other computers.
    if (/^(docker|br-|veth|virbr|bridge|vmnet)/.test(name)) continue;
    for (const i of list ?? []) {
      if (i.internal || i.family !== "IPv4" || i.address.startsWith("169.254.")) continue;
      out.push({ address: i.address, kind: kindOf(i.address) });
    }
  }
  return out.length ? out : [{ address: "127.0.0.1", kind: "this computer only" }];
}
