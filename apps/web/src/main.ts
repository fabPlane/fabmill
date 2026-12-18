#!/usr/bin/env bun
/** `bun run app` entry: see ./cli.ts for flags. */
import { runWebCli } from "./cli";

export { parseWebArgs, runWebCli, type WebCliOptions } from "./cli";

if (import.meta.main) {
  runWebCli(process.argv.slice(2)).then(
    () => process.exit(0),
    (err: unknown) => {
      console.error(`error: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    },
  );
}
