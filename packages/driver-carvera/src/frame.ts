/**
 * Makera framed-mode codec. Layout, big-endian:
 *   86 68 | LEN(2) | TYPE(1) | PAYLOAD(N) | CRC16(2) | 55 AA      with LEN = N + 3
 * CRC-16/XMODEM covers LEN + TYPE + PAYLOAD; header and footer are not covered.
 */
import { crc16Xmodem } from "@fab-mill/core";

export const FRAME_HEADER = [0x86, 0x68] as const;
export const FRAME_FOOTER = [0x55, 0xaa] as const;
/** Largest LEN a receiver accepts. */
export const MAX_FRAME_LEN = 8200;

/** Frame types. */
export const FrameType = {
  // host → machine
  CTRL_SINGLE: 0xa1,
  CTRL_MULTI: 0xa2,
  FILE_START: 0xb0,
  FILE_MD5: 0xb1,
  FILE_VIEW: 0xb2,
  FILE_DATA: 0xb3,
  FILE_END: 0xb4,
  FILE_CAN: 0xb5,
  FILE_RETRY: 0xb6,
  // machine → host
  STATUS_RES: 0x81,
  DIAG_RES: 0x82,
  LOAD_INFO: 0x83,
  LOAD_FINISH: 0x84,
  LOAD_ERROR: 0x85,
  NORMAL_INFO: 0x90,
} as const;
export type FrameTypeName = keyof typeof FrameType;

export interface MakeraFrame {
  type: number;
  payload: Uint8Array;
}

/** Encode one frame. Throws if the payload would exceed MAX_FRAME_LEN. */
export function encodeFrame(type: number, payload: Uint8Array | string = new Uint8Array()): Uint8Array {
  const body = typeof payload === "string" ? new TextEncoder().encode(payload) : payload;
  const len = body.length + 3;
  if (len > MAX_FRAME_LEN) throw new RangeError(`makera frame too long (LEN ${len} > ${MAX_FRAME_LEN})`);
  const out = new Uint8Array(body.length + 9);
  out[0] = FRAME_HEADER[0];
  out[1] = FRAME_HEADER[1];
  out[2] = (len >> 8) & 0xff;
  out[3] = len & 0xff;
  out[4] = type & 0xff;
  out.set(body, 5);
  const crc = crc16Xmodem(out.subarray(2, 5 + body.length));
  out[5 + body.length] = (crc >> 8) & 0xff;
  out[6 + body.length] = crc & 0xff;
  out[7 + body.length] = FRAME_FOOTER[0];
  out[8 + body.length] = FRAME_FOOTER[1];
  return out;
}

export interface FrameDecoderStats {
  frames: number;
  badCrc: number;
  badFrames: number;
  /** Bytes skipped while hunting for a header. */
  discarded: number;
}

/**
 * Streaming decoder: accepts arbitrary chunks, hunts for 86 68, validates LEN (3..8200), the
 * 55 AA footer and the CRC. On any framing error it drops the header byte and resyncs.
 */
export class FrameDecoder {
  private buf = new Uint8Array(0);
  readonly stats: FrameDecoderStats = { frames: 0, badCrc: 0, badFrames: 0, discarded: 0 };

  push(chunk: Uint8Array): MakeraFrame[] {
    const merged = new Uint8Array(this.buf.length + chunk.length);
    merged.set(this.buf, 0);
    merged.set(chunk, this.buf.length);
    let b = merged;
    const out: MakeraFrame[] = [];
    for (;;) {
      const start = findHeader(b);
      if (start < 0) {
        // Keep a trailing 0x86 in case the header straddles chunks.
        const keep = b.length > 0 && b[b.length - 1] === FRAME_HEADER[0] ? 1 : 0;
        this.stats.discarded += b.length - keep;
        b = b.slice(b.length - keep);
        break;
      }
      if (start > 0) {
        this.stats.discarded += start;
        b = b.slice(start);
      }
      if (b.length < 4) break;
      const len = (b[2]! << 8) | b[3]!;
      if (len < 3 || len > MAX_FRAME_LEN) {
        this.stats.badFrames++;
        b = b.slice(1);
        continue;
      }
      const total = 4 + len + 2;
      if (b.length < total) break;
      if (b[total - 2] !== FRAME_FOOTER[0] || b[total - 1] !== FRAME_FOOTER[1]) {
        this.stats.badFrames++;
        b = b.slice(1);
        continue;
      }
      const crcGot = (b[total - 4]! << 8) | b[total - 3]!;
      const crcCalc = crc16Xmodem(b.subarray(2, total - 4));
      if (crcGot !== crcCalc) {
        this.stats.badCrc++;
        b = b.slice(1);
        continue;
      }
      out.push({ type: b[4]!, payload: b.slice(5, total - 4) });
      this.stats.frames++;
      b = b.slice(total);
    }
    this.buf = b;
    return out;
  }

  reset(): void {
    this.buf = new Uint8Array(0);
  }
}

function findHeader(b: Uint8Array): number {
  for (let i = 0; i + 1 < b.length; i++) if (b[i] === FRAME_HEADER[0] && b[i + 1] === FRAME_HEADER[1]) return i;
  return -1;
}

/** Decode a single complete frame (throws on any error). Handy for tests and tooling. */
export function decodeFrame(bytes: Uint8Array): MakeraFrame {
  const d = new FrameDecoder();
  const frames = d.push(bytes);
  if (frames.length !== 1 || d.stats.discarded > 0) {
    throw new Error(`not exactly one valid makera frame (crc errors: ${d.stats.badCrc}, framing: ${d.stats.badFrames})`);
  }
  return frames[0]!;
}

/**
 * Escaping for file names / free-text arguments so the firmware's tokenizer does not split
 * or interpret them: space→0x01, ?→0x02, *→0x03, !→0x04, ~→0x05, backslash→"/".
 */
export function escapeArg(text: string): string {
  return text
    .replace(/\\/g, "/")
    .replace(/ /g, "\x01")
    .replace(/\?/g, "\x02")
    .replace(/\*/g, "\x03")
    .replace(/!/g, "\x04")
    .replace(/~/g, "\x05");
}

/** Inverse of escapeArg (backslashes are not restored: "/" is ambiguous). */
export function unescapeArg(text: string): string {
  return text
    .replace(/\x01/g, " ")
    .replace(/\x02/g, "?")
    .replace(/\x03/g, "*")
    .replace(/\x04/g, "!")
    .replace(/\x05/g, "~");
}
