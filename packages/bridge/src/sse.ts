/**
 * Server-Sent Events from the EventBus: `id:` / `event:` / `data:` frames, Last-Event-ID catch-up
 * from the bus ring buffers, periodic keep-alive comments, and cleanup when the client goes away
 * (request abort or stream cancel) or the bridge shuts down.
 */
import type { BusEnvelope, EventBus } from "@fab-mill/core";

export interface SseOptions<E extends { type: string }> {
  bus: EventBus<E>;
  lastEventId?: number;
  filter?: (e: E) => boolean;
  keepAliveMs?: number;
  /** Aborted when the HTTP client disconnects. */
  signal?: AbortSignal;
  /** Registry of live streams so the bridge can close them all on shutdown. */
  registry?: Set<() => void>;
}

const enc = new TextEncoder();

export function formatSseFrame(env: BusEnvelope<{ type: string }>): string {
  return `id: ${env.id}\nevent: ${env.event.type}\ndata: ${JSON.stringify(env.event)}\n\n`;
}

export function sseResponse<E extends { type: string }>(opts: SseOptions<E>): Response {
  let cleanup: () => void = () => {};
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      let lastSent = opts.lastEventId ?? 0;
      const write = (s: string) => {
        if (closed) return;
        try {
          controller.enqueue(enc.encode(s));
        } catch {
          cleanup();
        }
      };
      const send = (env: BusEnvelope<E>) => {
        if (env.id <= lastSent) return;
        if (opts.filter && !opts.filter(env.event)) return;
        lastSent = env.id;
        write(formatSseFrame(env));
      };
      write(`retry: 2000\n: fab-mill-bridge events\n\n`);
      if (opts.lastEventId !== undefined) for (const env of opts.bus.since(opts.lastEventId)) send(env);
      const unsubscribe = opts.bus.subscribe(send);
      const timer = setInterval(() => write(`: keep-alive ${Date.now()}\n\n`), opts.keepAliveMs ?? 15000);
      const onAbort = () => cleanup();
      cleanup = () => {
        if (closed) return;
        closed = true;
        unsubscribe();
        clearInterval(timer);
        opts.signal?.removeEventListener("abort", onAbort);
        opts.registry?.delete(cleanup);
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      };
      opts.registry?.add(cleanup);
      if (opts.signal?.aborted) cleanup();
      else opts.signal?.addEventListener("abort", onAbort, { once: true });
    },
    cancel() {
      cleanup();
    },
  });
  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    },
  });
}
