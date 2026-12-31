#!/usr/bin/env bun
/**
 * Simulator CLI.
 *   bun run packages/simulator/src/cli.ts run <file.gcode> [--preset fabmill-v1] [--out dir]
 *   bun run packages/simulator/src/cli.ts repl [--preset ..] [--protocol grblhal|text]
 *   bun run packages/simulator/src/cli.ts serve [--port 2222] [--protocol text|makera|grbl|grblhal|lpkf|lpkf-smcu2|lpkf-smcu4]
 *   bun run packages/simulator/src/cli.ts presets
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { formatSummary } from "./format";
import { listPresets } from "./presets";
import { runRepl } from "./repl";
import { runGcode, splitGcode } from "./run";
import { createSimulator, SIM_PROTOCOLS, type SimProtocol } from "./simulator";
import { serveTcp } from "./tcp-server";

const USAGE = `fab_mill simulator
  run <file.gcode> [--preset <id>] [--out <dir>]   simulate a job, write trace.svg + summary.json
  repl [--preset <id>] [--protocol grblhal|grbl|text|lpkf|lpkf-smcu2|lpkf-smcu4]
  serve [--port 2222] [--host 127.0.0.1] [--protocol text|makera|grbl|grblhal|lpkf|lpkf-smcu2|lpkf-smcu4] [--preset <id>]
  presets                                          list machine presets`;

export async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      preset: { type: "string", default: "fabmill-v1" },
      out: { type: "string" },
      protocol: { type: "string" },
      port: { type: "string", default: "2222" },
      host: { type: "string", default: "127.0.0.1" },
      help: { type: "boolean", short: "h" },
    },
  });
  const [cmd, ...rest] = positionals;
  if (!cmd || values.help) {
    console.log(USAGE);
    return cmd ? 0 : 1;
  }
  switch (cmd) {
    case "presets":
      for (const p of listPresets()) {
        console.log(`${p.id.padEnd(12)} ${p.name}`);
        console.log(`${"".padEnd(12)} travel ${p.travel.x}×${p.travel.y}×${p.travel.z} mm, ATC ${p.atc.enabled ? p.atc.slots.length + " slots" : "no"}, spindle ≤${p.spindle.maxRpm} rpm (rates/accels estimated)`);
      }
      return 0;
    case "run": {
      const file = rest[0];
      if (!file) throw new Error("run needs a G-code file");
      const lines = splitGcode(await Bun.file(file).text());
      const r = runGcode(lines, {
        preset: values.preset!,
        source: file,
        svg: { title: `Simulated job: ${file.split("/").pop()}`, subtitle: `preset ${values.preset} · @fab-mill/simulator` },
      });
      console.log(`Simulated ${file} on ${values.preset} in ${r.realMs.toFixed(0)} ms real time`);
      console.log(formatSummary(r.summary));
      if (values.out) {
        mkdirSync(values.out, { recursive: true });
        await Bun.write(join(values.out, "trace.svg"), r.svg);
        await Bun.write(join(values.out, "summary.json"), JSON.stringify(r.summary, null, 2));
        console.log(`  wrote        ${join(values.out, "trace.svg")}, ${join(values.out, "summary.json")}`);
      }
      return r.summary.ok ? 0 : 2;
    }
    case "repl": {
      const sim = createSimulator({ preset: values.preset!, timeScale: 1 });
      await runRepl(sim, protocolArg(values.protocol, "grblhal"));
      return 0;
    }
    case "serve": {
      const protocol = protocolArg(values.protocol, "text");
      const sim = createSimulator({ preset: values.preset!, timeScale: 1 });
      const srv = serveTcp(sim, { port: Number(values.port), hostname: values.host!, protocol });
      console.log(`fab_mill simulator (${values.preset}, ${protocol}) listening on tcp://${srv.hostname}:${srv.port}`);
      await new Promise<void>((resolve) => {
        process.on("SIGINT", () => {
          srv.stop();
          sim.stop();
          resolve();
        });
      });
      return 0;
    }
    default:
      console.error(USAGE);
      return 1;
  }
}

function protocolArg(v: string | undefined, def: SimProtocol): SimProtocol {
  const p = (v ?? def) as SimProtocol;
  if (!SIM_PROTOCOLS.includes(p)) throw new Error(`unknown protocol ${v} (${SIM_PROTOCOLS.join(", ")})`);
  return p;
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err: unknown) => {
      console.error(err instanceof Error ? err.message : err);
      process.exit(1);
    },
  );
}
