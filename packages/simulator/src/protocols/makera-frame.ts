/**
 * Simulator-side Makera frame codec (written independently of the driver's codec so the two
 * cross-check each other). Layout, big-endian:
 *   86 68 | LEN(2) | TYPE(1) | PAYLOAD(N) | CRC16(2) | 55 AA     LEN = N + 3
 * CRC-16/XMODEM over LEN + TYPE + PAYLOAD.
 */
import { crc16Xmodem } from "@fab-mill/core";

export const MAKERA = {
  CTRL_SINGLE: 0xa1,
  CTRL_MULTI: 0xa2,
  STATUS_RES: 0x81,
  DIAG_RES: 0x82,
  LOAD_INFO: 0x83,
  LOAD_FINISH: 0x84,
  LOAD_ERROR: 0x85,
  NORMAL_INFO: 0x90,
  MAX_LEN: 8200,
} as const;

export function encodeMakeraFrame(type: number, payload: Uint8Array): Uint8Array {
  const len = payload.length + 3;
  const out = new Uint8Array(payload.length + 9);
  out[0] = 0x86;
  out[1] = 0x68;
  out[2] = (len >> 8) & 0xff;
  out[3] = len & 0xff;
  out[4] = type;
  out.set(payload, 5);
  const crc = crc16Xmodem(out.subarray(2, 5 + payload.length));
  out[5 + payload.length] = (crc >> 8) & 0xff;
  out[6 + payload.length] = crc & 0xff;
  out[7 + payload.length] = 0x55;
  out[8 + payload.length] = 0xaa;
  return out;
}

export interface MakeraFrame {
  type: number;
  payload: Uint8Array;
}

/** Streaming decoder: hunts for the header, validates length, footer and CRC. */
export class MakeraFrameDecoder {
  private buf: number[] = [];
  badCrc = 0;
  badFrames = 0;

  constructor(private readonly strictCrc = true) {}

  push(data: Uint8Array): MakeraFrame[] {
    for (const b of data) this.buf.push(b);
    const out: MakeraFrame[] = [];
    for (;;) {
      // hunt header
      let i = 0;
      while (i + 1 < this.buf.length && !(this.buf[i] === 0x86 && this.buf[i + 1] === 0x68)) i++;
      if (i > 0) this.buf.splice(0, i);
      if (this.buf.length < 4) break;
      const len = (this.buf[2]! << 8) | this.buf[3]!;
      if (len < 3 || len > MAKERA.MAX_LEN) {
        this.badFrames++;
        this.buf.splice(0, 2);
        continue;
      }
      const total = 4 + len + 2;
      if (this.buf.length < total) break;
      const frame = Uint8Array.from(this.buf.slice(0, total));
      if (frame[total - 2] !== 0x55 || frame[total - 1] !== 0xaa) {
        this.badFrames++;
        this.buf.splice(0, 2);
        continue;
      }
      this.buf.splice(0, total);
      const crcGot = (frame[total - 4]! << 8) | frame[total - 3]!;
      const crcCalc = crc16Xmodem(frame.subarray(2, total - 4));
      if (crcGot !== crcCalc) {
        this.badCrc++;
        if (this.strictCrc) continue;
      }
      out.push({ type: frame[4]!, payload: frame.slice(5, total - 4) });
    }
    return out;
  }
}
