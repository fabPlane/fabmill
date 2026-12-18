/**
 * SMCU4 telegram codec (provisional SMCU4 notes in STATUS.md):
 *   "#" CRC(8 uppercase hex) F1(2 hex) F2(2 hex) FLAGS(2 hex) LEN(2 hex) PAYLOAD CR
 * CRC-32/ISO-HDLC over the ASCII text F1..PAYLOAD [C]. Payload ≤ 255 chars, commands separated
 * by ";" [C]. F1 = sender's transmit slot, F2 = last slot received from the peer, both 0–9 [I].
 */
import { crc32IsoHdlc } from "@fab-mill/core";

export interface Smcu4Telegram {
  /** Sender's transmit slot (0–9) [I]. */
  f1: number;
  /** Last slot received from the peer (acknowledged slot) [I]. */
  f2: number;
  flags: number;
  payload: string;
}

/**
 * FLAGS bits. ACK is [I]; the others appear on empty control telegrams and their meaning is
 * [U]. NAK_PROVISIONAL is what packages/simulator answers to a bad telegram — invented, not
 * provisional. TODO(hardware-verify): confirm these flag meanings on hardware.
 */
export const Smcu4Flags = {
  /** 0x02: acknowledgment [I]. */
  ACK: 0x02,
  /** 0x04: [U] — used by the simulator as a provisional NAK. */
  NAK_PROVISIONAL: 0x04,
  /** 0x10: [U]. */
  UNKNOWN_10: 0x10,
  /** 0x20: [U]. */
  UNKNOWN_20: 0x20,
} as const;

export const SMCU4_MAX_PAYLOAD = 255;
export const SMCU4_SLOTS = 10;
export const CR = "\r";

const hex2 = (n: number) => (n & 0xff).toString(16).toUpperCase().padStart(2, "0");
const hex8 = (n: number) => (n >>> 0).toString(16).toUpperCase().padStart(8, "0");

/** Encode one telegram including the leading "#" and trailing CR. */
export function encodeTelegram(t: Smcu4Telegram): string {
  if (t.payload.length > SMCU4_MAX_PAYLOAD) {
    throw new RangeError(`SMCU4 payload is ${t.payload.length} chars (max ${SMCU4_MAX_PAYLOAD})`);
  }
  if (/[\r#]/.test(t.payload)) throw new RangeError("SMCU4 payload must not contain CR or '#'");
  const body = hex2(t.f1) + hex2(t.f2) + hex2(t.flags) + hex2(t.payload.length) + t.payload;
  return `#${hex8(crc32IsoHdlc(body))}${body}${CR}`;
}

export type DecodeResult = { ok: true; telegram: Smcu4Telegram } | { ok: false; error: "format" | "crc"; text: string };

const TELEGRAM_RE = /^#([0-9A-F]{8})([0-9A-F]{2})([0-9A-F]{2})([0-9A-F]{2})([0-9A-F]{2})(.*)$/s;

/** Decode one telegram (trailing CR optional). Never throws. */
export function decodeTelegram(text: string): DecodeResult {
  const t = text.endsWith(CR) ? text.slice(0, -1) : text;
  const m = TELEGRAM_RE.exec(t);
  if (!m) return { ok: false, error: "format", text };
  const payload = m[6]!;
  if (payload.length !== parseInt(m[5]!, 16)) return { ok: false, error: "format", text };
  if (crc32IsoHdlc(t.slice(9)) !== parseInt(m[1]!, 16)) return { ok: false, error: "crc", text };
  return {
    ok: true,
    telegram: { f1: parseInt(m[2]!, 16), f2: parseInt(m[3]!, 16), flags: parseInt(m[4]!, 16), payload },
  };
}

/**
 * Streaming decoder: splits the inbound byte stream on CR, ignores LF and anything before a "#",
 * and returns decode results (good telegrams and rejected ones).
 */
export class TelegramStreamDecoder {
  private buf = "";
  readonly stats = { telegrams: 0, badCrc: 0, badFormat: 0 };

  push(chunk: Uint8Array | string): DecodeResult[] {
    if (typeof chunk === "string") this.buf += chunk;
    else for (const b of chunk) this.buf += String.fromCharCode(b);
    const out: DecodeResult[] = [];
    let idx: number;
    while ((idx = this.buf.indexOf(CR)) >= 0) {
      let raw = this.buf.slice(0, idx).replace(/\n/g, "");
      this.buf = this.buf.slice(idx + 1);
      const hash = raw.indexOf("#");
      if (hash < 0) continue;
      raw = raw.slice(hash);
      const r = decodeTelegram(raw);
      if (r.ok) this.stats.telegrams++;
      else if (r.error === "crc") this.stats.badCrc++;
      else this.stats.badFormat++;
      out.push(r);
    }
    return out;
  }

  reset(): void {
    this.buf = "";
  }
}

/** Split a payload into its ";"-terminated tokens (empty tokens dropped). */
export function splitPayload(payload: string): string[] {
  return payload
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/** Join commands into a payload; every command gets a trailing ";". */
export function joinPayload(commands: string[]): string {
  return commands.map((c) => (c.endsWith(";") ? c : c + ";")).join("");
}

/**
 * Pack commands into as few payloads as possible, each ≤ maxLen chars. Throws if a single
 * command is longer than maxLen.
 */
export function packCommands(commands: string[], maxLen = SMCU4_MAX_PAYLOAD): string[] {
  const out: string[] = [];
  let cur = "";
  for (const c of commands) {
    const tok = c.endsWith(";") ? c : c + ";";
    if (tok.length > maxLen) throw new RangeError(`SMCU4 command longer than ${maxLen} chars: ${c.slice(0, 40)}…`);
    if (cur.length + tok.length > maxLen) {
      out.push(cur);
      cur = "";
    }
    cur += tok;
  }
  if (cur) out.push(cur);
  return out;
}
