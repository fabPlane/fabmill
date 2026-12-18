/**
 * PROVISIONAL LPKF SMCU4 dialect (see STATUS.md). Only the telegram framing and
 * CRC are confirmed [C]; the command semantics below are our best inference [I] or pure
 * placeholders [U], kept here so driver-lpkf can be tested end to end. Everything marked
 * TODO(hardware-capture) must be replaced once a USB capture of a real SMCU4 exists.
 *
 * Telegram: "#" CRC(8 hex) F1(2 hex) F2(2 hex) FLAGS(2 hex) LEN(2 hex) PAYLOAD CR
 * CRC-32/ISO-HDLC over the ASCII text F1..PAYLOAD.
 * Units: integer motor steps (preset stepsPerMm, default 1000 = 1 µm/step) [I].
 * Coordinates are machine coordinates; work offsets are the host's job.
 */
import { crc32IsoHdlc } from "@fab-mill/core";
import type { SimulatorHost } from "../host";
import type { MachineListener, VirtualMachine } from "../machine";
import { ProtocolSession, type ByteSink } from "./session";

export interface Smcu4Telegram {
  f1: number;
  f2: number;
  flags: number;
  payload: string;
}

const hex2 = (n: number) => (n & 0xff).toString(16).toUpperCase().padStart(2, "0");

export function encodeSmcu4(t: Smcu4Telegram): string {
  if (t.payload.length > 255) throw new Error("SMCU4 payload too long");
  const body = hex2(t.f1) + hex2(t.f2) + hex2(t.flags) + hex2(t.payload.length) + t.payload;
  const crc = crc32IsoHdlc(body).toString(16).toUpperCase().padStart(8, "0");
  return `#${crc}${body}\r`;
}

/** Decode one telegram (without the trailing CR). Returns null on framing/CRC error. */
export function decodeSmcu4(text: string): Smcu4Telegram | { error: "format" | "crc" } {
  const m = /^#([0-9A-F]{8})([0-9A-F]{2})([0-9A-F]{2})([0-9A-F]{2})([0-9A-F]{2})(.*)$/s.exec(text);
  if (!m) return { error: "format" };
  const len = parseInt(m[5]!, 16);
  const payload = m[6]!;
  if (payload.length !== len) return { error: "format" };
  const body = text.slice(9);
  const crc = crc32IsoHdlc(body);
  if (crc !== parseInt(m[1]!, 16)) return { error: "crc" };
  return { f1: parseInt(m[2]!, 16), f2: parseInt(m[3]!, 16), flags: parseInt(m[4]!, 16), payload };
}

export const SMCU4_FLAGS = { ACK: 0x02, NAK_PROVISIONAL: 0x04 } as const;

/** Logical output ports [C]: OUT 400-407; OUT_3 (403) = vacuum [C]. */
export const LPKF_PORTS = { OUT_BASE: 400, VACUUM: 403, IN_BASE: 410 } as const;

export class LpkfSession extends ProtocolSession {
  private buf = "";
  private slot = 0;
  private headDown = false;
  private workZ: number | null = null;
  private freeZ = -1;
  private xyFeed = 1200;
  private zFeed = 300;
  private rpm = 30000;
  private cur = { x: 0, y: 0 };
  private pendingErrors: number[] = [];
  private ports = new Map<number, number>();
  readonly received: Smcu4Telegram[] = [];
  keepAlives = 0;

  constructor(machine: VirtualMachine, host: SimulatorHost, send: ByteSink) {
    super(machine, host, send);
    this.cur = { x: machine.pos.x, y: machine.pos.y };
  }

  protected listener(): MachineListener {
    return { alarm: (a) => this.pendingErrors.push(100 + a.code) };
  }

  private steps(): number {
    return this.machine.preset.stepsPerMm.x;
  }

  receive(data: Uint8Array): void {
    this.stats.bytesIn += data.length;
    for (const b of data) {
      if (b === 0x0d) {
        const t = this.buf;
        this.buf = "";
        if (t.length) this.telegram(t);
      } else if (b !== 0x0a) this.buf += String.fromCharCode(b);
    }
    this.kick();
  }

  private reply(f2: number, flags: number, payload: string): void {
    this.slot = (this.slot + 1) % 10;
    this.send(encodeSmcu4({ f1: this.slot, f2, flags, payload }));
  }

  private telegram(text: string): void {
    const t = decodeSmcu4(text);
    if ("error" in t) {
      if (t.error === "crc") this.stats.badCrc++;
      else this.stats.badFrames++;
      // TODO(hardware-capture): real NAK behaviour unknown; provisional NAK flag + E-2 (crc) / E-1.
      this.reply(0, SMCU4_FLAGS.NAK_PROVISIONAL, t.error === "crc" ? "E-2;" : "E-1;");
      return;
    }
    this.received.push(t);
    this.stats.linesIn++;
    const out: string[] = [];
    for (const raw of t.payload.split(";")) {
      const cmd = raw.trim();
      if (!cmd) continue;
      try {
        const r = this.command(cmd);
        if (r) out.push(r);
      } catch {
        out.push("E1;");
      }
    }
    while (this.pendingErrors.length) out.push(`E${this.pendingErrors.shift()};`);
    this.reply(t.f1, SMCU4_FLAGS.ACK, out.join(""));
  }

  private submit(line: string): void {
    this.machine.submit(line, (r) => {
      if (!r.ok) this.pendingErrors.push(r.code);
    });
  }

  private mm(steps: string | undefined): number {
    const v = Number(steps);
    if (!Number.isFinite(v)) throw new Error("bad number");
    return v / this.steps();
  }

  private moveXY(x: number, y: number): void {
    this.cur = { x, y };
    const mode = this.headDown ? `G1` : `G0`;
    this.submit(`G53 ${mode} X${x.toFixed(4)} Y${y.toFixed(4)}${this.headDown ? ` F${this.xyFeed.toFixed(1)}` : ""}`);
  }

  /** Returns a reply token (with trailing ";") or null. */
  private command(cmd: string): string | null {
    const m = /^(!?[A-Z]{2})\s*(.*)$/.exec(cmd);
    if (!m) throw new Error("syntax");
    const op = m[1]!;
    const args = m[2]!.length ? m[2]!.split(",").map((s) => s.trim()) : [];
    const mach = this.machine;
    switch (op) {
      case "IN":
        this.headDown = false;
        this.workZ = null;
        this.cur = { x: mach.pos.x, y: mach.pos.y };
        return null;
      case "!KA":
        this.keepAlives++;
        return null;
      case "OS": {
        const s = mach.snapshot();
        let word = 0;
        if (s.state !== "Idle") word |= 0x01;
        if (this.headDown) word |= 0x02;
        if (s.spindleRpm > 0) word |= 0x04;
        if (s.outputs.vacuum) word |= 0x08;
        if (s.alarm) word |= 0x10;
        if (s.homed) word |= 0x20;
        return `OS${word};`; // TODO(hardware-capture): real status word layout [U]
      }
      case "!ON": {
        const axis = Number(args[0] ?? 1);
        const p = mach.snapshot().mpos;
        const v = axis === 1 ? p.x : axis === 2 ? p.y : p.z;
        return `ON${axis},${Math.round(v * this.steps())};`;
      }
      case "PA":
        this.moveXY(this.mm(args[0]), this.mm(args[1]));
        return null;
      case "PR":
        this.moveXY(this.cur.x + this.mm(args[0]), this.cur.y + this.mm(args[1]));
        return null;
      case "PD":
        this.headDown = true;
        if (this.workZ !== null) this.submit(`G53 G1 Z${this.workZ.toFixed(4)} F${this.zFeed.toFixed(1)}`);
        return null;
      case "PU":
        this.headDown = false;
        this.submit(`G53 G0 Z${this.freeZ.toFixed(4)}`);
        return null;
      case "!ZA":
        this.workZ = this.mm(args[0]);
        if (this.headDown) this.submit(`G53 G1 Z${this.workZ.toFixed(4)} F${this.zFeed.toFixed(1)}`);
        return null;
      case "!ZR":
        this.workZ = (this.workZ ?? mach.pos.z) + this.mm(args[0]);
        if (this.headDown) this.submit(`G53 G1 Z${this.workZ.toFixed(4)} F${this.zFeed.toFixed(1)}`);
        return null;
      case "!ZP": // free-drive (park) height [I]
        this.freeZ = this.mm(args[0]);
        return null;
      case "VS":
        this.xyFeed = (Number(args[0]) * 60) / 1000; // µm/s → mm/min [I]
        return null;
      case "!VZ":
        this.zFeed = (Number(args[0]) * 60) / 1000;
        return null;
      case "!VU":
      case "!AS":
      case "!AU":
      case "!JU":
      case "!RS":
      case "!SR":
      case "!TS":
      case "!TW":
      case "!TD":
      case "!TM":
      case "!CM":
      case "IW":
      case "!RV":
      case "!WV":
      case "!RC":
      case "!WC":
        return null; // accepted, no simulated effect
      case "!WR": {
        const port = Number(args[0]);
        const value = Number(args[1] ?? 0);
        this.ports.set(port, value);
        if (port === LPKF_PORTS.VACUUM) this.submit(value ? "M801" : "M802");
        return null;
      }
      case "!RD": {
        const port = Number(args[0]);
        return `RD${port},${this.ports.get(port) ?? 0};`;
      }
      case "!SS": // TODO(hardware-capture): spindle speed command unknown [U]; value = rpm × 1000 [C scaling]
        this.rpm = Number(args[0]) / 1000;
        return null;
      case "!EM": // TODO(hardware-capture): spindle on/off assumed !EM [I]
        this.submit(Number(args[0]) ? `M3 S${Math.round(this.rpm)}` : "M5");
        return null;
      case "!TC": {
        const t = mach.preset.toolSetter;
        this.headDown = false;
        this.submit(`G53 G0 Z${this.freeZ.toFixed(4)}`);
        this.submit(`G53 G0 X${t.x.toFixed(4)} Y${(t.y - 10).toFixed(4)}`);
        return null;
      }
      case "!TL": // TODO(hardware-capture): magazine tool change command unknown [U]
        this.submit(`M6 T${Number(args[0])}`);
        return null;
      case "!IS":
        this.submit("$H");
        this.cur = { x: mach.preset.home.x, y: mach.preset.home.y };
        return null;
      case "!GO":
      case "!RP":
        mach.cycleStart();
        return null;
      case "!ST":
        mach.feedHold();
        return null;
      case "!CB":
        mach.softReset();
        if (mach.alarm) mach.clearAlarm();
        this.headDown = false;
        return null;
      case "AA":
      case "AR": {
        const cx = (op === "AR" ? 0 : 0) + this.mm(args[0]) + (op === "AR" ? this.cur.x : 0);
        const cy = this.mm(args[1]) + (op === "AR" ? this.cur.y : 0);
        const ang = (Number(args[2]) * Math.PI) / 180;
        const r = Math.hypot(this.cur.x - cx, this.cur.y - cy);
        const th0 = Math.atan2(this.cur.y - cy, this.cur.x - cx);
        const ex = cx + r * Math.cos(th0 + ang);
        const ey = cy + r * Math.sin(th0 + ang);
        const i = cx - this.cur.x;
        const j = cy - this.cur.y;
        this.submit(`G53 ${ang < 0 ? "G2" : "G3"} X${ex.toFixed(4)} Y${ey.toFixed(4)} I${i.toFixed(4)} J${j.toFixed(4)} F${this.xyFeed.toFixed(1)}`);
        this.cur = { x: ex, y: ey };
        return null;
      }
      default:
        return "E1;";
    }
  }

  portValue(port: number): number {
    return this.ports.get(port) ?? 0;
  }
}
