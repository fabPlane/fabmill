import { describe, expect, test } from "bun:test";
import { join } from "node:path";

const CLI = join(import.meta.dir, "../src/index.ts");

async function readLine(stream: ReadableStream<Uint8Array>, match: RegExp, ms = 15000): Promise<string> {
  const reader = stream.getReader();
  const dec = new TextDecoder();
  let buf = "";
  const end = Date.now() + ms;
  try {
    while (Date.now() < end) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value);
      const line = buf.split("\n").find((l) => match.test(l));
      if (line) return line;
    }
  } finally {
    reader.releaseLock();
  }
  throw new Error(`no line matching ${match} in: ${buf}`);
}

describe("fab-mill bridge CLI", () => {
  test("stays alive after binding and exits cleanly on SIGTERM", async () => {
    const proc = Bun.spawn([process.execPath, CLI, "bridge", "--port", "0"], { stdout: "pipe", stderr: "pipe" });
    const line = await readLine(proc.stdout, /listening on/);
    const url = /(http:\/\/\S+)/.exec(line)![1]!;
    await Bun.sleep(1500);
    expect(proc.exitCode).toBeNull(); // the old bug: main() returned 0 right after binding
    const health = (await (await fetch(`${url}/health`)).json()) as { ok: boolean };
    expect(health.ok).toBe(true);
    proc.kill("SIGTERM");
    expect(await proc.exited).toBe(0);
  });
});
