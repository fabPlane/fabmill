/** Offline only. Reads a local JSONL byte-stream log; never connects to a machine. */
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { Smcu4ExchangeCheck } from "../packages/driver-lpkf/src/smcu4-exchange-check";

async function main(): Promise<void> {
  const path = process.argv[2];
  if (!path || process.argv.length !== 3) throw new Error("Usage: bun run scripts/check-smcu4-exchanges.ts <local-log.jsonl>");
  const check = new Smcu4ExchangeCheck();
  let lineNumber = 0;
  const lines = createInterface({ input: createReadStream(path), crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      lineNumber += 1;
      if (!line.trim()) continue;
      let row: unknown;
      try { row = JSON.parse(line); } catch { throw new Error(`Invalid JSON on line ${lineNumber}`); }
      if (typeof row !== "object" || row === null || !("dir" in row) || !("raw" in row) ||
          (row.dir !== "H->M" && row.dir !== "M->H") || typeof row.raw !== "string") {
        throw new Error(`Invalid log row on line ${lineNumber}`);
      }
      check.accept(row.dir, row.raw);
    }
    console.log(JSON.stringify({ scope: "Numbered SMCU4 exchange check", ...check.finish() }, null, 2));
  } finally { lines.close(); }
}
main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Exchange check failed");
  process.exitCode = 1;
});
