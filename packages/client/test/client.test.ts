/**
 * Client unit tests against an injected fetch: SSE parsing, response validation, BridgeError
 * mapping and the bearer header. No server is started here (see bridge-smoke.test.ts).
 */
import { describe, expect, test } from "bun:test";
import { BridgeError, createClient, SseParser } from "../src";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("SseParser", () => {
  test("parses ids, events, multi-line data, comments, CRLF and split chunks", () => {
    const p = new SseParser();
    expect(p.push(": hello\n\nid: 1\nevent: machine.status\nda")).toEqual([]);
    expect(p.push('ta: {"a":1}\n\n')).toEqual([{ id: "1", event: "machine.status", data: '{"a":1}' }]);
    expect(p.push("data: x\r\ndata: y\r\n\r\n")).toEqual([{ id: "1", event: "message", data: "x\ny" }]);
    expect(p.push("retry: 2000\n\n")).toEqual([]);
  });
});

describe("createClient", () => {
  test("sends the bearer token and validates health", async () => {
    const seen: Request[] = [];
    const c = createClient({
      baseUrl: "http://bridge.test/",
      token: "tok",
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        seen.push(new Request(input, init));
        return json({ ok: true, name: "fab-mill-bridge", version: "0.1.0", sessions: 2 });
      }) as typeof fetch,
    });
    expect(await c.health()).toEqual({ ok: true, name: "fab-mill-bridge", version: "0.1.0", sessions: 2 });
    expect(seen[0]!.url).toBe("http://bridge.test/health");
    expect(seen[0]!.headers.get("authorization")).toBe("Bearer tok");
  });

  test("{ok:false} becomes a BridgeError with the ToolError code", async () => {
    const c = createClient({
      fetch: (async () =>
        json({ ok: false, error: { code: "precondition", message: "localOnly" } }, 409)) as unknown as typeof fetch,
    });
    const err = await c.call("machine_home", { sessionId: "s" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BridgeError);
    expect((err as BridgeError).code).toBe("precondition");
    expect((err as BridgeError).status).toBe(409);
  });

  test("malformed results are rejected; unreachable bridge → unavailable", async () => {
    const bad = createClient({ fetch: (async () => json({ ok: true, result: { state: 42 } })) as unknown as typeof fetch });
    expect(((await bad.status("s").catch((e: unknown) => e)) as BridgeError).code).toBe("internal");
    const down = createClient({
      fetch: (async () => {
        throw new TypeError("connection refused");
      }) as unknown as typeof fetch,
    });
    expect(((await down.health().catch((e: unknown) => e)) as BridgeError).code).toBe("unavailable");
    const html = createClient({ fetch: (async () => new Response("<html>", { status: 502 })) as unknown as typeof fetch });
    expect(((await html.tools().catch((e: unknown) => e)) as BridgeError).code).toBe("internal");
  });

  test("events() validates frames and stops on abort", async () => {
    const enc = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(ctl) {
        ctl.enqueue(enc.encode('id: 7\nevent: machine.disconnected\ndata: {"type":"machine.disconnected","sessionId":"s1"}\n\n'));
        ctl.enqueue(enc.encode('id: 8\nevent: bogus\ndata: {"type":"bogus"}\n\n'));
        ctl.enqueue(enc.encode("id: 9\ndata: not json\n\n"));
      },
    });
    let lastEventId: string | null = null;
    const c = createClient({
      fetch: (async (_u: unknown, init?: RequestInit) => {
        lastEventId = new Headers(init?.headers).get("last-event-id");
        return new Response(body, { headers: { "content-type": "text/event-stream" } });
      }) as unknown as typeof fetch,
    });
    const ac = new AbortController();
    const got: unknown[] = [];
    const invalid: string[] = [];
    const done = c.events({
      signal: ac.signal,
      lastEventId: 5,
      onEvent: (e, meta) => {
        got.push([e, meta]);
        if (invalid.length >= 1) ac.abort();
      },
      onInvalid: (raw) => {
        invalid.push(raw.data);
        if (invalid.length === 2) ac.abort();
      },
    });
    await done;
    expect(lastEventId!).toBe("5");
    expect(got).toEqual([[{ type: "machine.disconnected", sessionId: "s1" }, { id: "7" }]]);
    expect(invalid).toEqual(['{"type":"bogus"}', "not json"]);
  });
});
