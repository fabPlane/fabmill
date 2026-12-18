/**
 * Entry points: runBridgeCli prints exactly one ready line in HTTP mode, and stdio mode speaks
 * MCP on stdout (checked in a subprocess so this test runner's stdout is untouched). Also a
 * second real driver (carvera over the simulator's framed makera protocol).
 */
import { describe, expect, test } from "bun:test";
import { createClient } from "@fab-mill/client";
import { runBridgeCli, startBridge } from "../src";

describe("runBridgeCli", () => {
  test("HTTP mode prints one ready line and serves", async () => {
    const lines: string[] = [];
    const h = await runBridgeCli({ port: 0, hostname: "127.0.0.1", token: null, handleSignals: false, out: (l) => lines.push(l) });
    try {
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(/^fab-mill-bridge listening on http:\/\/127\.0\.0\.1:\d+$/);
      expect((await createClient({ baseUrl: h.url! }).health()).ok).toBe(true);
    } finally {
      await h.stop();
    }
    await h.closed;
  });

  test("stdio mode speaks MCP on stdout", async () => {
    const entry = new URL("../src/index.ts", import.meta.url).pathname;
    const proc = Bun.spawn(
      ["bun", "-e", `import { runBridgeCli } from ${JSON.stringify(entry)}; await runBridgeCli({ stdio: true, token: null });`],
      { stdin: "pipe", stdout: "pipe", stderr: "pipe", env: { ...process.env, FAB_MILL_LOG: "warn" } },
    );
    try {
      const send = (msg: unknown) => proc.stdin.write(JSON.stringify(msg) + "\n");
      send({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } },
      });
      send({ jsonrpc: "2.0", method: "notifications/initialized" });
      send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
      await proc.stdin.flush();
      const reader = proc.stdout.pipeThrough(new TextDecoderStream()).getReader();
      let buf = "";
      const msgs: any[] = [];
      const deadline = Date.now() + 15000;
      while (msgs.length < 2 && Date.now() < deadline) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += value;
        let i: number;
        while ((i = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          if (line) msgs.push(JSON.parse(line)); // every stdout line must be JSON-RPC
        }
      }
      await reader.cancel();
      expect(msgs[0].result.serverInfo.name).toBe("fab-mill-bridge");
      const jog = msgs[1].result.tools.find((t: any) => t.name === "machine_jog");
      expect(jog.annotations.destructiveHint).toBe(true);
    } finally {
      proc.stdin.end();
      proc.kill();
      await proc.exited;
    }
  });
});

describe("carvera over the simulator", () => {
  test("connect, status, disconnect", async () => {
    const running = startBridge({ hostname: "127.0.0.1", port: 0, token: null });
    try {
      const c = createClient({ baseUrl: running.url });
      const s = await c.connect({ driver: "carvera", transport: { kind: "simulator", preset: "carvera-c1" } });
      expect(s.driver).toBe("carvera");
      const st = await c.status(s.sessionId);
      expect(Number.isFinite(st.mpos.x)).toBe(true);
      await c.disconnect(s.sessionId);
    } finally {
      await running.stop();
    }
  });
});
