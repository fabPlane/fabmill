#!/usr/bin/env bun
/**
 * fab-mill CLI.
 *   pcb      --copper F_Cu.gtl --edge Edge_Cuts.gm1 --drill board.drl --preset fabmill-v1 --out dir
 *   connect | status | home | jog | run <file.gcode|file.drl>   (machine: --sim [preset] | --tcp host:port | --serial path)
 *   bridge   [--port 4040] [--host 127.0.0.1] [--stdio]
 *   sim      run|repl|serve|presets ...  (the simulator CLI)
 *   presets | drivers
 */
import { parseArgs } from "node:util";
import { listPresets, main as simMain } from "@fab-mill/simulator";
import { connectCommand, homeCommand, jogCommand, runCommand, statusCommand } from "./commands";
import { pcbCommand } from "./pcb";
import { createCliRegistry } from "./registry";

export const USAGE = `fab-mill — clean-room CNC / PCB-mill control

PCB pipeline (Gerber + Excellon → CAM → G-code → simulator → SVG + summary):
  fab-mill pcb --copper <F_Cu.gtl> [--edge <Edge_Cuts.gm1>] [--drill <PTH.drl> --drill <NPTH.drl>]
               [--preset fabmill-v1] [--out <dir>] [--tool-diameter 0.2] [--passes 2]
               [--depth 0.05] [--outline-tool 1.0] [--no-tabs] [--no-autolevel] [--png]

Machine (default: built-in simulator; real hardware needs --allow-hardware):
  fab-mill connect|status|home [--driver grbl|carvera|lpkf|lpkf-smcu2] [--sim <preset>] [--protocol <p>]
                                [--tcp host:port] [--serial <path> --baud 115200]
  fab-mill jog --x 10 --y 5 [--z -1] [--feed 1000] [--home] [...connection flags]
  fab-mill run <job.gcode|holes.drl> [--out <dir>] [--no-home] [...connection flags]

Bridge (HTTP + SSE + MCP for fabDesk / agents):
  fab-mill bridge [--port 4040] [--host 127.0.0.1] [--stdio]

Other:
  LPKF simulator presets infer the driver and model (--sim lpkf-s62|lpkf-s63|lpkf-s64|lpkf-s103|lpkf-s104).
  Hardware: --model S62|S63|S64|S103|S104, --observed opts into numbered SMCU4.
  fab-mill sim run|repl|serve|presets ...    simulator CLI
  fab-mill presets | drivers`;

export async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  if (cmd === "sim") return simMain(rest);
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    strict: true,
    options: {
      copper: { type: "string" },
      edge: { type: "string" },
      drill: { type: "string", multiple: true },
      preset: { type: "string" },
      out: { type: "string" },
      name: { type: "string" },
      "tool-diameter": { type: "string" },
      passes: { type: "string" },
      depth: { type: "string" },
      "outline-tool": { type: "string" },
      "no-tabs": { type: "boolean" },
      "no-autolevel": { type: "boolean" },
      dialect: { type: "string" },
      png: { type: "boolean" },
      model: { type: "string" },
      observed: { type: "boolean" },
      driver: { type: "string" },
      sim: { type: "string" },
      protocol: { type: "string" },
      tcp: { type: "string" },
      serial: { type: "string" },
      baud: { type: "string" },
      "allow-hardware": { type: "boolean" },
      x: { type: "string" },
      y: { type: "string" },
      z: { type: "string" },
      feed: { type: "string" },
      home: { type: "boolean" },
      "no-home": { type: "boolean" },
      port: { type: "string" },
      host: { type: "string" },
      stdio: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  switch (cmd) {
    case "pcb":
      return pcbCommand(values);
    case "connect":
      return connectCommand(values);
    case "status":
      return statusCommand(values);
    case "home":
      return homeCommand(values);
    case "jog":
      return jogCommand(values);
    case "run": {
      const file = positionals[0];
      if (!file) throw new Error("run needs a file (G-code or Excellon)");
      return runCommand(file, values);
    }
    case "bridge": {
      const { runBridgeCli } = await import("@fab-mill/bridge");
      const handle = await runBridgeCli({
        ...(values.port ? { port: Number(values.port) } : {}),
        ...(values.host ? { hostname: values.host } : {}),
        ...(values.stdio ? { stdio: true } : {}),
      });
      // Stay alive until SIGINT/SIGTERM (or stdin closing in --stdio mode) stops the bridge.
      await handle.closed;
      return 0;
    }
    case "presets":
      for (const p of listPresets()) console.log(`${p.id.padEnd(12)} ${p.name}`);
      return 0;
    case "drivers":
      for (const d of createCliRegistry().list()) {
        console.log(`${d.id.padEnd(8)} ${d.name}${d.provisional ? " [provisional]" : ""} — ${d.description}`);
      }
      return 0;
    default:
      console.log(USAGE);
      return cmd && cmd !== "help" && cmd !== "--help" ? 1 : 0;
  }
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err: unknown) => {
      console.error(`error: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    },
  );
}
