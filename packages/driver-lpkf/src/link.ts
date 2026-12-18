/**
 * Smcu4Link: the ping-pong telegram layer. One telegram in flight; F1 cycles 0–9, F2 carries
 * the last slot received from the machine [I]. A reply that the dialect recognises as our ack
 * completes the request; a NAK or a corrupted reply fails it; silence for `timeoutMs` (default
 * 2000 ms) fails it with error 173 semantics.
 */
import { ToolError, type Transport } from "@fab-mill/core";
import type { Smcu4Dialect, Smcu4Reply } from "./dialect";
import { readTimeoutError, smcu4Error } from "./errors";
import { SMCU4_SLOTS, TelegramStreamDecoder, encodeTelegram, type Smcu4Telegram } from "./telegram";

export interface LinkReply {
  telegram: Smcu4Telegram;
  tokens: Smcu4Reply[];
}

interface InFlight {
  f1: number;
  payload: string;
  resolve: (r: LinkReply) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class Smcu4Link {
  private decoder = new TelegramStreamDecoder();
  private txSlot = 0;
  private rxSlot = 0;
  private inFlight: InFlight | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  private off: Array<() => void> = [];
  private unsolicited = new Set<(t: Smcu4Telegram) => void>();
  readonly stats = { sent: 0, acks: 0, naks: 0, badCrc: 0, badFormat: 0, timeouts: 0 };

  constructor(
    readonly transport: Transport,
    readonly dialect: Smcu4Dialect,
    readonly timeoutMs = 2000,
  ) {}

  start(): void {
    if (this.off.length) return;
    this.off.push(this.transport.onData((c) => this.onData(c)));
    this.off.push(this.transport.onClose(() => this.fail(new ToolError("unavailable", "LPKF: transport closed"))));
  }

  stop(err: Error = new ToolError("unavailable", "LPKF: link stopped")): void {
    this.fail(err);
    for (const o of this.off.splice(0)) o();
    this.decoder.reset();
  }

  /** Listen for telegrams that are not replies to our request. */
  onUnsolicited(l: (t: Smcu4Telegram) => void): () => void {
    this.unsolicited.add(l);
    return () => this.unsolicited.delete(l);
  }

  /** Send one payload and wait for its ack. E<n> tokens are returned, not thrown. */
  request(payload: string): Promise<LinkReply> {
    return this.exclusive(() => {
      const f1 = this.txSlot;
      this.txSlot = (this.txSlot + 1) % SMCU4_SLOTS;
      const text = encodeTelegram({ f1, f2: this.rxSlot, flags: 0, payload });
      return this.sendRaw(text, f1, payload);
    });
  }

  /**
   * Low level: write an already-encoded telegram (possibly deliberately corrupted, for tests)
   * and wait for the reply to slot f1.
   */
  sendRaw(text: string, f1: number, payload = ""): Promise<LinkReply> {
    return new Promise<LinkReply>((resolve, reject) => {
      if (!this.transport.isOpen) return reject(new ToolError("unavailable", "LPKF: transport is closed"));
      const timer = setTimeout(() => {
        if (this.inFlight?.f1 !== f1) return;
        this.stats.timeouts++;
        this.settle(readTimeoutError(`no ack for "${payload.slice(0, 60)}"`));
      }, this.timeoutMs);
      this.inFlight = { f1, payload, resolve, reject, timer };
      this.stats.sent++;
      this.transport.write(text).catch((e: unknown) => this.settle(e instanceof Error ? e : new Error(String(e))));
    });
  }

  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  private onData(chunk: Uint8Array): void {
    for (const r of this.decoder.push(chunk)) {
      if (!r.ok) {
        if (r.error === "crc") this.stats.badCrc++;
        else this.stats.badFormat++;
        // A corrupted reply may have been our ack: fail rather than guess.
        this.settle(new ToolError("unavailable", `LPKF: corrupted reply telegram (${r.error})`, { lpkfError: r.error === "crc" ? -2 : -1 }));
        continue;
      }
      const t = r.telegram;
      this.rxSlot = t.f1;
      const cur = this.inFlight;
      if (cur && this.dialect.isNak(t)) {
        this.stats.naks++;
        const tokens = this.dialect.parseReply(t.payload);
        const e = tokens.find((x) => x.kind === "error");
        this.settle(
          e && e.kind === "error"
            ? smcu4Error(e.code, "telegram rejected by the machine (NAK)")
            : new ToolError("unavailable", "LPKF: telegram rejected by the machine (NAK)"),
        );
        continue;
      }
      if (cur && this.dialect.isAckFor(t, cur.f1)) {
        this.stats.acks++;
        this.settle(null, { telegram: t, tokens: this.dialect.parseReply(t.payload) });
        continue;
      }
      for (const l of this.unsolicited) l(t);
    }
  }

  private settle(err: Error | null, reply?: LinkReply): void {
    const cur = this.inFlight;
    if (!cur) return;
    this.inFlight = null;
    clearTimeout(cur.timer);
    if (err) cur.reject(err);
    else cur.resolve(reply!);
  }

  private fail(err: Error): void {
    this.settle(err);
  }
}
