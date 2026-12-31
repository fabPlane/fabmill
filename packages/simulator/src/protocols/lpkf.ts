/** Provisional SMCU2 lines and dual-mode SMCU4 emulation. */
import { LPKF_MODELS } from "@fab-mill/protocol";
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
  private observed = false;
  private heartbeat?: ReturnType<typeof setInterval>;
  private get ascii() { return this.machine.preset.lpkfModel === "S62"; }
  private get series() { return this.ascii || this.observed; }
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

  constructor(machine: VirtualMachine, host: SimulatorHost, send: ByteSink, heartbeatMs = 0) {
    super(machine, host, send);
    if (heartbeatMs > 0 && !this.ascii)
      this.heartbeat = setInterval(() => { if (this.observed) this.reply(0, 8, ""); }, heartbeatMs);
    this.cur = { x: machine.pos.x, y: machine.pos.y };
  }

  override dispose(): void {
    clearInterval(this.heartbeat);
    super.dispose();
  }

  emitEvent(code: number): void {
    if (this.observed) this.reply(0, 0x80, `E${code};`);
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
      if (b === 0x0d || (this.ascii && (b === 10 || b === 59))) {
        const t = this.buf;
        this.buf = "";
        if (!t.trim()) continue;
        if (this.ascii) {
          this.stats.linesIn++;
          this.send(this.result(t.trim()) + "\r\n");
        } else this.telegram(t);
      } else if (b !== 0x0a) this.buf += String.fromCharCode(b);
    }
    this.kick();
  }

  private reply(f2: number, flags: number, payload: string): void {
    this.slot = (this.slot + 1) % 10;
    this.send(encodeSmcu4({ f1: this.slot, f2, flags, payload }));
  }

  private result(command: string): string {
    try {
      const result = this.command(command);
      if (this.pendingErrors.length) return `E${this.pendingErrors.shift()};`;
      return result ?? "E0;";
    } catch {
      return "E1;";
    }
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
    if (!t.payload) {
      if (t.flags === 4) {
        this.observed = false;
        this.reply(t.f1, 5, "");
        return;
      }
      if (t.flags === 16 && t.f1 === 6) {
        this.observed = true;
        this.reply(6, 2, "");
        return;
      }
      if (t.flags === 32) this.observed = false;
      if (t.flags === 32 || t.flags === 2) return;
    }
    if (this.observed) {
      const match = /^([0-9A-F]{2})([^;]+);$/.exec(t.payload);
      if (!match || t.flags !== 0 || t.f1 > 9) {
        this.stats.badFrames++;
        return;
      }
      this.reply(t.f1, 2, "");
      this.reply(t.f1, 0, match[1]! + this.result(match[2]!));
      return;
    }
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
    if (!steps || !Number.isFinite(v)) throw new Error("bad number");
    return v / this.steps();
  }

  private moveXY(x: number, y: number): void {
    const { travel } = this.machine.preset;
    if (x < 0 || x > travel.x || y < 0 || y > travel.y) throw new Error("XY travel");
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
      case "OI":
        return "S62;";
      case "!RV":
        if (args[0] === "21" && mach.preset.lpkfModel && !this.ascii)
          return `${LPKF_MODELS[mach.preset.lpkfModel].rv21DeviceId};`;
        return null;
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
        return `${this.observed ? "" : "OS"}${word};`; // TODO(hardware-capture): real status word layout [U]
      }
      case "!ON": {
        const axis = Number(args[0] ?? 1);
        const snapshot = mach.snapshot();
        const p = snapshot.mpos;
        if (snapshot.state === "Idle") this.cur = { x: p.x, y: p.y };
        if (this.series && ![0, 1, 2].includes(axis)) throw new Error("axis");
        const v = this.series ? [p.x, p.y, -p.z][axis]! : axis === 1 ? p.x : axis === 2 ? p.y : p.z;
        if (this.observed) return `${Math.round(v * this.steps())};`;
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
        if (this.series && this.workZ !== null) this.freeZ = this.workZ;
        this.submit(`G53 G0 Z${this.freeZ.toFixed(4)}`);
        return null;
      case "!ZA": {
        const z = this.mm(args[0]) * (this.series ? -1 : 1);
        if (z > 0 || z < -mach.preset.travel.z) throw new Error("Z travel");
        this.workZ = z;
        if (this.series) return null;
        if (this.headDown) this.submit(`G53 G1 Z${this.workZ.toFixed(4)} F${this.zFeed.toFixed(1)}`);
        return null;
      }
      case "!ZR": {
        const z = (this.workZ ?? mach.pos.z) + this.mm(args[0]) * (this.series ? -1 : 1);
        if (z > 0 || z < -mach.preset.travel.z) throw new Error("Z travel");
        this.workZ = z;
        if (this.headDown) this.submit(`G53 G1 Z${this.workZ.toFixed(4)} F${this.zFeed.toFixed(1)}`);
        return null;
      }
      case "!ZP": {
        const z = this.mm(args[0]);
        if (this.series || z > 0 || z < -mach.preset.travel.z) throw new Error("Z travel");
        this.freeZ = z;
        return null;
      }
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
      case "!WV":
      case "!RC":
      case "!WC":
        return null; // accepted, no simulated effect
      case "!WR": {
        const port = Number(args[0]);
        const value = Number(args[1] ?? 0);
        this.ports.set(port, value);
        if (port === LPKF_PORTS.VACUUM || (port === 0 && args[2] === "8")) this.submit(value ? "M801" : "M802");
        return null;
      }
      case "!RD": {
        const port = Number(args[0]);
        return `RD${port},${this.ports.get(port) ?? 0};`;
      }
      case "!RM": {
        const rpm = Number(args[0]) * 1000;
        if (!Number.isInteger(rpm / 1000) || rpm < 0 || rpm > mach.preset.spindle.maxRpm) throw new Error("RPM");
        this.submit(rpm ? `M3 S${rpm}` : "M5");
        return null;
      }
      case "!SS": // TODO(hardware-capture): spindle speed command unknown [U]; value = rpm × 1000 [C scaling]
        if (!(Number(args[0]) >= 0 && Number(args[0]) <= mach.preset.spindle.maxRpm * 1000)) throw new Error("RPM");
        this.rpm = Number(args[0]) / 1000;
        return null;
      case "!EM": // TODO(hardware-capture): spindle on/off assumed !EM [I]
        this.submit(Number(args[0]) ? `M3 S${Math.round(this.rpm)}` : "M5");
        return null;
      case "!TL":
      case "!TC": {
        if (op === "!TL" || this.series) {
          const n = Number(args[0]);
          if (!Number.isInteger(n) || n < 1 || n > mach.preset.atc.slots.length) throw new Error("slot");
          this.headDown = false;
          this.workZ = null;
          this.submit(`M6 T${n}`);
          return null;
        }
        const t = mach.preset.toolSetter;
        this.headDown = false;
        this.submit(`G53 G0 Z${this.freeZ.toFixed(4)}`);
        this.submit(`G53 G0 X${t.x.toFixed(4)} Y${(t.y - 10).toFixed(4)}`);
        return null;
      }
      case "!IS":
        this.workZ = null;
        this.headDown = false;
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
        const cx = this.mm(args[0]) + (op === "AR" ? this.cur.x : 0);
        const cy = this.mm(args[1]) + (op === "AR" ? this.cur.y : 0);
        const ang = (Number(args[2]) * Math.PI) / 180;
        if (!Number.isFinite(ang) || !ang || Math.abs(ang) > 2 * Math.PI) throw new Error("arc sweep");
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
