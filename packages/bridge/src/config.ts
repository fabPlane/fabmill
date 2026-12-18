/**
 * Env-first bridge configuration (fabDesk config.ts style): every setting has an env var and a
 * default, explicit options win over both. Default bind is loopback only, port 4040.
 */

export const DEFAULT_BRIDGE_PORT = 4040;
export const DEFAULT_BRIDGE_HOST = "127.0.0.1";
export const BRIDGE_VERSION = "0.1.0";

export interface BridgeConfig {
  hostname: string;
  port: number;
  token?: string;
}

function envPort(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 65535) {
    throw new Error(`FAB_MILL_BRIDGE_PORT must be an integer 0-65535 (got "${raw}")`);
  }
  return n;
}

/** Resolve the bridge config from explicit options, then env, then defaults. */
export function resolveBridgeConfig(
  opts: { hostname?: string; port?: number; token?: string } = {},
  env: Record<string, string | undefined> = process.env,
): BridgeConfig {
  const token = opts.token ?? (env.FAB_MILL_TOKEN?.trim() || undefined);
  return {
    hostname: opts.hostname ?? (env.FAB_MILL_BRIDGE_HOST?.trim() || DEFAULT_BRIDGE_HOST),
    port: opts.port ?? envPort(env.FAB_MILL_BRIDGE_PORT) ?? DEFAULT_BRIDGE_PORT,
    ...(token ? { token } : {}),
  };
}

/** Loopback peers are "local"; everything else is a remote caller (localOnly tools refused). */
export function isLoopbackAddress(address: string | undefined | null): boolean {
  if (!address) return false;
  const a = address.toLowerCase();
  return a === "127.0.0.1" || a === "::1" || a === "::ffff:127.0.0.1" || a === "localhost";
}

/** Origin header check (blocks browser pages on other sites from driving the machine). */
export function isAllowedOrigin(origin: string | undefined | null): boolean {
  if (!origin) return true;
  try {
    const host = new URL(origin).hostname.replace(/^\[|\]$/g, "");
    return host === "localhost" || host === "127.0.0.1" || host === "::1";
  } catch {
    return false;
  }
}
