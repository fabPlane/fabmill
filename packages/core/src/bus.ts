/**
 * Typed EventBus with per-topic ring buffers for SSE catch-up and coalescing of high-rate topics
 * (DRO/status frames are merged to ~33 ms; structural events are never dropped).
 */
import type { z } from "zod/v4";

export interface BusEnvelope<E> {
  id: number;
  at: number;
  event: E;
}

export interface EventBusOptions<E> {
  schema?: z.ZodType<E>;
  /** Ring buffer size per topic. */
  bufferSize?: number;
  /** Topics coalesced to at most one event per window (latest wins). */
  coalesce?: { topics: string[]; windowMs: number };
}

type Listener<E> = (env: BusEnvelope<E>) => void;

export class EventBus<E extends { type: string }> {
  private seq = 0;
  private buffers = new Map<string, BusEnvelope<E>[]>();
  private listeners = new Set<Listener<E>>();
  private pending = new Map<string, E>();
  private timers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(private readonly opts: EventBusOptions<E> = {}) {}

  /** Coalescing key: topic plus session (if the event carries one). */
  private key(e: E): string {
    const s = (e as { sessionId?: unknown }).sessionId;
    return typeof s === "string" ? `${e.type}:${s}` : e.type;
  }

  publish(event: E): void {
    const ev = this.opts.schema ? this.opts.schema.parse(event) : event;
    const co = this.opts.coalesce;
    if (co && co.topics.includes(ev.type)) {
      const k = this.key(ev);
      this.pending.set(k, ev);
      if (!this.timers.has(k)) {
        this.timers.set(
          k,
          setTimeout(() => {
            this.timers.delete(k);
            const latest = this.pending.get(k);
            this.pending.delete(k);
            if (latest) this.deliver(latest);
          }, co.windowMs),
        );
      }
      return;
    }
    this.deliver(ev);
  }

  /** Flush coalesced events immediately (tests, shutdown). */
  flush(): void {
    for (const [k, t] of this.timers) {
      clearTimeout(t);
      const ev = this.pending.get(k);
      if (ev) this.deliver(ev);
    }
    this.timers.clear();
    this.pending.clear();
  }

  private deliver(event: E): void {
    const env: BusEnvelope<E> = { id: ++this.seq, at: Date.now(), event };
    const buf = this.buffers.get(event.type) ?? [];
    buf.push(env);
    const max = this.opts.bufferSize ?? 200;
    if (buf.length > max) buf.splice(0, buf.length - max);
    this.buffers.set(event.type, buf);
    for (const l of [...this.listeners]) l(env);
  }

  subscribe(listener: Listener<E>, filter?: (e: E) => boolean): () => void {
    const wrapped: Listener<E> = filter ? (env) => filter(env.event) && listener(env) : listener;
    this.listeners.add(wrapped);
    return () => this.listeners.delete(wrapped);
  }

  /** Buffered events with id > sinceId, in id order (for SSE Last-Event-ID catch-up). */
  since(sinceId = 0): BusEnvelope<E>[] {
    return [...this.buffers.values()]
      .flat()
      .filter((e) => e.id > sinceId)
      .sort((a, b) => a.id - b.id);
  }

  close(): void {
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    this.listeners.clear();
  }
}
