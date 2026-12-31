/** Serializes transactions on one transport. Legacy SMCU4 completes on ACK,
 * numbered SMCU4 requires ACK then completion, SMCU2 expects one ASCII reply. */
import { ToolError, type Transport } from "@fab-mill/core";
import { classifySmcu4Reply } from "./smcu4";
import type { Smcu4Dialect, Smcu4Reply } from "./dialect";
import { readTimeoutError, smcu4Error } from "./errors";
import { SMCU4_SLOTS, TelegramStreamDecoder, encodeTelegram, type Smcu4Telegram } from "./telegram";

export interface LinkReply {
  telegram: Smcu4Telegram;
  tokens: Smcu4Reply[];
}

interface InFlight {
  flags: number;
  ackSeen: boolean;
  f1: number;
  payload: string;
  resolve: (r: LinkReply) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  completionTimeoutMs: number;
}

export class Smcu4Link {
  lastHeartbeatAt: number | null = null;
  private commandId = 0;
  private line = "";
  private asciiDesynced = false;
  /** ASCII replies still owed to an interrupted command; dropped on arrival. */
  private asciiStale = 0;
  /** Numbered commands we stopped waiting for; their late results are still acknowledged. */
  private readonly abandoned = new Set<string>();
  /** Bumped by stop(): work queued under an older generation is rejected, never sent. */
  private generation = 0;
  private interruption: Error | null = null;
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
    readonly completionTimeoutMs = 3_600_000,
  ) {}

  start(): void {
    this.asciiDesynced = false;
    this.asciiStale = 0;
    this.abandoned.clear();
    if (this.off.length) return;
    this.off.push(this.transport.onData((c) => this.onData(c)));
    this.off.push(this.transport.onClose(() => this.fail(new ToolError("unavailable", "LPKF: transport closed"))));
  }

  stop(err: Error = new ToolError("unavailable", "LPKF: link stopped")): void {
    this.fail(err);
    for (const o of this.off.splice(0)) o();
    this.decoder.reset();
    this.line = "";
    this.lastHeartbeatAt = null;
  }

  /** Listen for telegrams that are not replies to our request. */
  onUnsolicited(l: (t: Smcu4Telegram) => void): () => void {
    this.unsolicited.add(l);
    return () => this.unsolicited.delete(l);
  }

  async synchronize(): Promise<void> {
    if (this.dialect.mode !== "numbered") return;
    await this.exclusive(async () => {
      for (const [flags, f1] of [[4, 0], [16, 6]] as const) {
        await this.sendRaw(encodeTelegram({ f1, f2: 0, flags, payload: "" }), f1, "", flags);
      }
      this.commandId = this.txSlot = 0;
    });
  }

  async closeSession(): Promise<void> {
    if (this.dialect.mode !== "numbered") return;
    await this.exclusive(async () => {
      for (const flags of [32, 4])
        await this.transport.write(encodeTelegram({ f1: 0, f2: this.rxSlot, flags, payload: "" }));
    });
  }

  request(payload: string): Promise<LinkReply> {
    return this.exclusive(() => {
      const f = this.frame(payload);
      return this.sendRaw(f.text, f.f1, f.payload);
    });
  }

  /**
   * Reject the pending request and everything queued behind it with `reason`, without waiting
   * for the controller. A numbered command may complete only when its move ends, so waiting
   * would hold back a stop for as long as the move takes.
   */
  interrupt(reason: Error): void {
    this.generation++;
    this.interruption = reason;
    const cur = this.inFlight;
    if (!cur) return;
    if (this.dialect.mode === "ascii") this.asciiStale++;
    else if (this.dialect.mode === "numbered" && !cur.flags) this.abandoned.add(cur.payload.slice(0, 2));
    this.settle(reason);
  }

  /**
   * interrupt(), then send `payloads` ahead of any later request. Every payload is written even
   * if an earlier one fails or goes unanswered; once one has, the rest do not wait for replies.
   * Rejects with the first failure.
   */
  preempt(payloads: string[], reason: Error): Promise<LinkReply[]> {
    this.interrupt(reason);
    return this.exclusive(async () => {
      const replies: LinkReply[] = [];
      let failure: unknown = null;
      for (const p of payloads) {
        const f = this.frame(p);
        if (failure || this.asciiDesynced) {
          failure ??= new ToolError("unavailable", "LPKF: stop sent on a link that lost sync");
          await this.transport.write(f.text).catch(() => undefined);
          continue;
        }
        try {
          replies.push(await this.sendRaw(f.text, f.f1, f.payload, 0, this.timeoutMs));
        } catch (e) {
          failure = e;
        }
      }
      if (failure) throw failure;
      return replies;
    });
  }

  private frame(payload: string): { text: string; f1: number; payload: string } {
    if (this.dialect.mode === "ascii") return { text: payload + "\r", f1: 0, payload };
    if (this.dialect.mode === "numbered") {
      if (!/^[^;\s]+;$/.test(payload)) throw new ToolError("invalid_args", "Expected one compact SMCU4 command");
      this.commandId = (this.commandId + 1) & 255;
      const id = this.commandId.toString(16).toUpperCase().padStart(2, "0");
      this.abandoned.delete(id); // the ID is being reused
      payload = id + payload;
    }
    const f1 = this.txSlot;
    this.txSlot = (this.txSlot + 1) % SMCU4_SLOTS;
    return { text: encodeTelegram({ f1, f2: this.rxSlot, flags: 0, payload }), f1, payload };
  }

  /**
   * Low level: write an already-encoded telegram (possibly deliberately corrupted, for tests)
   * and wait for the reply to slot f1.
   */
  sendRaw(
    text: string,
    f1: number,
    payload = "",
    flags = 0,
    completionTimeoutMs = this.completionTimeoutMs,
  ): Promise<LinkReply> {
    return new Promise<LinkReply>((resolve, reject) => {
      if (!this.transport.isOpen) return reject(new ToolError("unavailable", "LPKF: transport is closed"));
      if (this.dialect.mode === "ascii" && this.asciiDesynced)
        return reject(new ToolError("unavailable", "LPKF: ASCII link lost sync after a timeout; reconnect"));
      const timer = setTimeout(() => {
        if (this.inFlight?.f1 !== f1) return;
        this.stats.timeouts++;
        if (this.dialect.mode === "ascii") this.asciiDesynced = true;
        this.settle(readTimeoutError(`no ack for "${payload.slice(0, 60)}"`));
      }, this.timeoutMs);
      this.inFlight = { f1, payload, flags, ackSeen: false, resolve, reject, timer, completionTimeoutMs };
      this.stats.sent++;
      this.transport.write(text).catch((e: unknown) => this.settle(e instanceof Error ? e : new Error(String(e))));
    });
  }

  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const generation = this.generation;
    const run = this.chain.then(() => {
      if (generation !== this.generation) throw this.interruption!;
      return fn();
    });
    this.chain = run.catch(() => undefined);
    return run;
  }

  private onData(chunk: Uint8Array): void {
    if (this.dialect.mode === "ascii") {
      for (const byte of chunk) {
        if (byte === 13 || byte === 10 || byte === 59) {
          if (this.line && this.asciiStale > 0) this.asciiStale--;
          else if (this.line && this.inFlight && !this.asciiDesynced) {
            this.stats.acks++;
            this.complete({ f1: 0, f2: 0, flags: 0, payload: this.line }, this.line);
          }
          this.line = "";
        } else this.line += String.fromCharCode(byte);
      }
      return;
    }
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
      if (this.dialect.mode === "numbered") {
        if (t.flags === 8 && !t.payload) this.lastHeartbeatAt = Date.now();
        if (cur?.flags) {
          if (!t.payload && (cur.flags === 4 ? t.flags === 5 : t.flags === 2 && t.f2 === 6)) {
            this.settle(null, { telegram: t, tokens: [] });
            continue;
          }
        } else if (cur) {
          const match = classifySmcu4Reply({ ...cur, f2: 0 }, t, cur.ackSeen);
          if (match.kind === "transport-ack") {
            cur.ackSeen = true;
            this.stats.acks++;
            clearTimeout(cur.timer);
            cur.timer = setTimeout(() => {
              if (this.inFlight !== cur) return;
              this.stats.timeouts++;
              this.settle(readTimeoutError("no completion"));
            }, cur.completionTimeoutMs);
            continue;
          }
          if (match.kind === "completion") {
            const ack = encodeTelegram({ f1: this.txSlot, f2: t.f1, flags: 2, payload: "" });
            void this.transport.write(ack).then(() => {
              if (this.inFlight === cur) this.complete(t, match.result);
            }, () => {
              if (this.inFlight === cur) this.fail(new ToolError("unavailable", "LPKF: ACK failed"));
            });
            continue;
          }
        }
        if (t.flags === 0 && this.abandoned.delete(t.payload.slice(0, 2))) {
          void this.transport
            .write(encodeTelegram({ f1: this.txSlot, f2: t.f1, flags: 2, payload: "" }))
            .catch(() => undefined);
          continue;
        }
        for (const l of this.unsolicited) l(t);
        continue;
      }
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

  private complete(telegram: Smcu4Telegram, result: string): void {
    const command = this.inFlight!.payload.slice(this.dialect.mode === "numbered" ? 2 : 0, -1);
    if (/^-?\d+$/.test(result)) {
      if (command === "OS") result = "OS" + result;
      if (/^!ON[012]$/.test(command)) result = `ON${command.at(-1)},${result}`;
    }
    const tokens = result === "E0" ? [] : this.dialect.parseReply(result + ";");
    this.settle(null, { telegram, tokens });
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
