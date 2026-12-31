/** Strict, offline replay of observed numbered CircuitPro exchanges against a
 * virtual S63. No transport/driver registration, hardware commands, timers or
 * interpretation of the synthetic controller's status/coordinate semantics. */
import { classifyObservedReply, observedCommandId } from "./s63-observed";
import { decodeTelegram, type Smcu4Telegram } from "./telegram";

export type ReplayDirection = "H->M" | "M->H";
export interface ReplayCounts {
  frames: number;
  commands: number;
  transportAcks: number;
  completions: number;
  hostAcks: number;
  controlFrames: number;
  maxUnackedReplies: number;
}

/** The captures contain only one command awaiting a numbered completion, while
 * up to five completed replies can still be awaiting independent host ACKs.
 * A truncated/mismatched replay never counts as fully verified. Control frames
 * outside the numbered exchange are counted but not semantically validated. */
export class S63VirtualReplay {
  private pending: { telegram: Smcu4Telegram; ackSeen: boolean } | undefined;
  private readonly awaitingHostAck = new Set<number>();
  private failed = false;
  private readonly counts: ReplayCounts = {
    frames: 0, commands: 0, transportAcks: 0, completions: 0,
    hostAcks: 0, controlFrames: 0, maxUnackedReplies: 0,
  };

  private reject(reason: string): never {
    this.failed = true;
    throw new Error(`virtual S63 replay frame ${this.counts.frames}: ${reason}`);
  }

  accept(direction: ReplayDirection, raw: string): void {
    if (this.failed) this.reject("previous replay error");
    this.counts.frames += 1;
    const decoded = decodeTelegram(raw);
    if (!decoded.ok) this.reject(`invalid ${decoded.error}`);
    const t = decoded.telegram;
    if (t.f1 > 9 || t.f2 > 9) this.reject("slot outside observed range");
    if (direction === "H->M") {
      if (t.flags === 0 && t.payload) {
        if (!observedCommandId(t)) this.reject("malformed numbered command");
        if (this.pending) this.reject("previous command awaits completion");
        this.pending = { telegram: t, ackSeen: false };
        this.counts.commands += 1;
        return;
      }
      if (t.flags === 2 && !t.payload) {
        if (!this.awaitingHostAck.delete(t.f2)) this.reject("orphan host acknowledgement");
        this.counts.hostAcks += 1;
        return;
      }
    } else if (direction === "M->H") {
      if (t.flags === 0 && t.payload) {
        if (!this.pending) this.reject("orphan numbered completion");
        const classification = classifyObservedReply(this.pending.telegram, t, this.pending.ackSeen);
        if (classification.kind !== "completion") this.reject("unmatched or premature completion");
        if (this.awaitingHostAck.has(t.f1)) this.reject("reply slot reused before host acknowledgement");
        this.pending = undefined;
        this.awaitingHostAck.add(t.f1);
        this.counts.completions += 1;
        this.counts.maxUnackedReplies = Math.max(this.counts.maxUnackedReplies, this.awaitingHostAck.size);
        return;
      }
      if (t.flags === 2 && !t.payload && this.pending) {
        if (this.pending.ackSeen) this.reject("duplicate transport acknowledgement");
        if (classifyObservedReply(this.pending.telegram, t, false).kind !== "transport-ack") {
          this.reject("acknowledgement for wrong command slot");
        }
        this.pending.ackSeen = true;
        this.counts.transportAcks += 1;
        return;
      }
    } else this.reject("unknown direction");
    // Handshake/idle traffic is intentionally unclassified; the captured
    // response flags were chosen by the emulator, not attested by hardware.
    if (t.payload || ![2, 4, 5, 16, 32].includes(t.flags)) this.reject("unclassified frame shape");
    if (this.pending && t.flags === 4) this.reject("reset/control frame during pending command");
    this.counts.controlFrames += 1;
  }

  finish(): Readonly<ReplayCounts> {
    if (this.failed) this.reject("previous replay error");
    if (this.pending) this.reject("truncated command exchange");
    if (this.awaitingHostAck.size) this.reject("truncated host acknowledgement sequence");
    if (!this.counts.commands) this.reject("no numbered exchanges to verify");
    return { ...this.counts };
  }
}
