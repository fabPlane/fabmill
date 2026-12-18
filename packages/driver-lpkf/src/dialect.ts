/**
 * Smcu4Dialect: every part of the SMCU4 conversation that is [I]nferred or [U]nknown in
 * our provisional notes (STATUS.md) lives behind this interface — handshake, reply format, status word,
 * spindle, tool change, homing, abort, reset pulse. `provisionalSmcu4Dialect` matches what
 * packages/simulator/src/protocols/lpkf.ts accepts; it is NOT verified against a real machine.
 * TODO(hardware-capture): replace each method body once a USB capture exists.
 */
import { sleep, type Transport } from "@fab-mill/core";
import { Axis, CB, GO, IN, IS, OS, RP, ST, TC, keepAlive, readPosition } from "./commands";
import { Smcu4Flags, splitPayload, type Smcu4Telegram } from "./telegram";

export interface Smcu4StatusBits {
  busy: boolean;
  headDown: boolean;
  spindle: boolean;
  vacuum: boolean;
  alarm: boolean;
  homed: boolean;
  raw: number;
}

export type Smcu4Reply =
  | { kind: "error"; code: number }
  | { kind: "status"; word: number }
  | { kind: "position"; axis: number; steps: number }
  | { kind: "port"; port: number; value: number }
  | { kind: "other"; text: string };

export interface Smcu4Dialect {
  readonly name: string;
  /** True while any part is unverified against hardware. */
  readonly provisional: boolean;
  /** Commands sent once after the link opens. */
  handshake(): string[];
  /** Periodic keep-alive command. */
  keepAlive(): string;
  /** Reference all axes. */
  home(): string[];
  /** Spindle on at rpm, or off for rpm 0. */
  spindle(rpm: number): string[];
  /** Automatic tool change to tool n. */
  toolChange(tool: number): string[];
  /** Query that yields a status word and the X/Y/Z positions. */
  statusQuery(): string[];
  parseStatusWord(word: number): Smcu4StatusBits;
  /** Parse a reply payload into tokens. */
  parseReply(payload: string): Smcu4Reply[];
  feedHold(): string[];
  resume(): string[];
  /** Stop motion and clear the command buffer. */
  abort(): string[];
  /** Clear an alarm / error state. */
  unlock(): string[];
  /** Is `reply` the acknowledgment of the telegram we sent in slot `sentF1`? */
  isAckFor(reply: Smcu4Telegram, sentF1: number): boolean;
  /** Is `reply` a negative acknowledgment (CRC / format rejection)? */
  isNak(reply: Smcu4Telegram): boolean;
  /** Controller reset; a no-op unless the transport exposes modem-control lines. */
  resetPulse(transport: Transport): Promise<void>;
}

/** Status-word bits used by the provisional dialect [U]. */
export const PROVISIONAL_STATUS_BITS = {
  BUSY: 0x01,
  HEAD_DOWN: 0x02,
  SPINDLE: 0x04,
  VACUUM: 0x08,
  ALARM: 0x10,
  HOMED: 0x20,
} as const;

export const provisionalSmcu4Dialect: Smcu4Dialect = {
  name: "smcu4-provisional",
  provisional: true,

  // TODO(hardware-capture): real handshake unknown [I]; IN + keep-alive is our guess.
  handshake: () => [IN(), keepAlive(30000)],
  keepAlive: () => keepAlive(30000),
  // TODO(hardware-capture): "!IS 0" = reference all axes is [I].
  home: () => [IS(0)],
  // TODO(hardware-capture): speed command unknown [U] (value ×1000 is [C]); on/off via !EM is [I].
  spindle: (rpm) => (rpm > 0 ? [`!SS ${Math.round(rpm * 1000)}`, "!EM1"] : ["!EM0"]),
  // TODO(hardware-capture): !TC (tool-change position) is [I]; the magazine pick command !TL is [U].
  toolChange: (tool) => [TC(), `!TL ${Math.trunc(tool)}`],
  statusQuery: () => [OS(), readPosition(Axis.X), readPosition(Axis.Y), readPosition(Axis.Z)],
  // TODO(hardware-capture): status word layout [U].
  parseStatusWord: (word) => {
    const b = PROVISIONAL_STATUS_BITS;
    return {
      busy: (word & b.BUSY) !== 0,
      headDown: (word & b.HEAD_DOWN) !== 0,
      spindle: (word & b.SPINDLE) !== 0,
      vacuum: (word & b.VACUUM) !== 0,
      alarm: (word & b.ALARM) !== 0,
      homed: (word & b.HOMED) !== 0,
      raw: word,
    };
  },
  // TODO(hardware-capture): reply token format [U] except E<n> [C].
  parseReply: (payload) =>
    splitPayload(payload).map((tok): Smcu4Reply => {
      let m = /^E(-?\d+)$/.exec(tok);
      if (m) return { kind: "error", code: Number(m[1]) };
      m = /^OS(\d+)$/.exec(tok);
      if (m) return { kind: "status", word: Number(m[1]) };
      m = /^ON(\d+),(-?\d+)$/.exec(tok);
      if (m) return { kind: "position", axis: Number(m[1]), steps: Number(m[2]) };
      m = /^RD(\d+),(-?\d+)$/.exec(tok);
      if (m) return { kind: "port", port: Number(m[1]), value: Number(m[2]) };
      return { kind: "other", text: tok };
    }),
  // TODO(hardware-capture): !ST / !GO / !RP / !CB meanings are [I].
  feedHold: () => [ST()],
  resume: () => [GO(), RP()],
  abort: () => [ST(), CB()],
  unlock: () => [CB()],
  // TODO(hardware-capture): ack = FLAGS 0x02 with F2 echoing our F1 is [I].
  isAckFor: (reply, sentF1) => (reply.flags & Smcu4Flags.ACK) !== 0 && reply.f2 === sentF1,
  // TODO(hardware-capture): there is no confirmed NAK; 0x04 is the simulator's invention [U].
  isNak: (reply) => (reply.flags & Smcu4Flags.NAK_PROVISIONAL) !== 0 && (reply.flags & Smcu4Flags.ACK) === 0,
  // Pulse one modem-control line 500 ms, then wait 3000 ms [C timing / I purpose].
  // Which line (DTR vs RTS) is [U]; we pulse DTR. No-op when the transport has no setSignals.
  resetPulse: async (transport) => {
    if (!transport.setSignals) return;
    await transport.setSignals({ dtr: true });
    await sleep(500);
    await transport.setSignals({ dtr: false });
    await sleep(3000);
  },
};
