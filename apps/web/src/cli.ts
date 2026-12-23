/**
 * CLI for the web app (shared by `bun run app` and the packaged release entry).
 *
 * `bun run app` — start the fab_mill web app (UI + CAM/simulation API + embedded bridge).
 *
 *   bun run app [--port 4320] [--host 127.0.0.1] [--samples <dir>[,<dir>...]] [--allow-hardware]
 *
 * The port comes from --port, then the PORT env var, then 4320. Extra sample folders also come
 * from FAB_MILL_SAMPLE_DIRS (comma-separated). The process stays up until SIGINT / SIGTERM.
 *
 * `serve`, `service`, `link`, … as the first argument select the job server (@fab-mill/server).
 */
import { parseArgs } from "node:util";
import { isServerCommand, runServerCli } from "@fab-mill/server";
import { DEFAULT_WEB_PORT, startWebApp, WEB_VERSION, type StartWebOptions } from "./app";

export interface WebCliOptions {
  port: number;
  hostname: string;
  sampleDirs: string[];
  allowHardware: boolean;
}

export function parseWebArgs(argv: string[], env: Record<string, string | undefined> = process.env): WebCliOptions {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    options: {
      port: { type: "string", short: "p" },
      host: { type: "string" },
      samples: { type: "string", multiple: true },
      "allow-hardware": { type: "boolean" },
    },
  });
  const rawPort = values.port ?? env.PORT;
  const port = rawPort === undefined || rawPort === "" ? DEFAULT_WEB_PORT : Number(rawPort);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`invalid port "${rawPort}"`);
  const sampleDirs = [...(values.samples ?? []), ...(env.FAB_MILL_SAMPLE_DIRS ? [env.FAB_MILL_SAMPLE_DIRS] : [])]
    .flatMap((s) => s.split(","))
    .map((s) => s.trim())
    .filter(Boolean);
  return {
    port,
    hostname: values.host ?? env.FAB_MILL_WEB_HOST ?? "127.0.0.1",
    sampleDirs,
    allowHardware: values["allow-hardware"] ?? env.FAB_MILL_ALLOW_HARDWARE === "1",
  };
}

/**
 * Parse argv, start the app and block until SIGINT / SIGTERM. `defaults` lets a packaged build
 * inject its pre-bundled client and examples folder (see scripts/build-release.ts).
 */
export async function runWebCli(
  argv: string[],
  { version = WEB_VERSION, ...defaults }: Pick<StartWebOptions, "client" | "examplesDir"> & { version?: string } = {},
): Promise<void> {
  if (isServerCommand(argv[0])) return runServerCli(argv, { version });
  const o = parseWebArgs(argv);
  const running = await startWebApp({ ...defaults, ...o });
  console.log(`fab_mill web app listening on ${running.url}`);
  console.log(`  bridge (HTTP + SSE + MCP) embedded at ${running.url}/bridge · machine: simulator${o.allowHardware ? " + hardware (allowed)" : " only"}`);
  if (o.sampleDirs.length) console.log(`  extra samples: ${o.sampleDirs.join(", ")}`);
  console.log("  press Ctrl+C to stop");
  await new Promise<void>((resolve) => {
    const stop = (sig: string) => {
      console.log(`\n${sig}: stopping`);
      void running.stop().then(resolve, resolve);
    };
    process.once("SIGINT", () => stop("SIGINT"));
    process.once("SIGTERM", () => stop("SIGTERM"));
  });
}
