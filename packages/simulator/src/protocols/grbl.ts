/**
 * Grbl 1.1 / grblHAL dialect: ok / error:N / ALARM:N, "<...>" status with MPos/FS/WCO/Ov,
 * [MSG:], [PRB:], [GC:], $$/$#/$G/$I, real-time bytes (? ! ~ Ctrl-X, 0x85 jog cancel, 0x90-0x9D
 * overrides) and an RX-buffer model so character-counting streamers can be checked.
 */
import { ERROR_TEXT } from "../errors";
import type { MachineListener } from "../machine";
import { ProtocolSession, f3, type ByteSink } from "./session";
import type { SimulatorHost } from "../host";
import type { VirtualMachine } from "../machine";

export type GrblFlavor = "grbl" | "grblhal";

export class GrblSession extends ProtocolSession {
  private buf = "";
  private pendingBytes = 0;
  private settings = new Map<number, number>();

  constructor(
    machine: VirtualMachine,
    host: SimulatorHost,
    send: ByteSink,
    readonly flavor: GrblFlavor = "grblhal",
  ) {
    super(machine, host, send);
    const p = machine.preset;
    const entries: Array<[number, number]> = [
      [0, 10], [1, 25], [2, 0], [3, 0], [4, 0], [5, 0], [6, 0], [10, 1], [11, p.junctionDeviation], [12, 0.002],
      [13, 0], [20, p.softLimits ? 1 : 0], [21, p.hardLimits ? 1 : 0], [22, 1], [23, (p.home.x === 0 ? 1 : 0) | (p.home.y === 0 ? 2 : 0)], [24, 25], [25, p.homingRate],
      [26, 250], [27, 1], [30, p.spindle.maxRpm], [31, p.spindle.minRpm], [32, 0],
      [100, p.stepsPerMm.x], [101, p.stepsPerMm.y], [102, p.stepsPerMm.z],
      [110, p.maxRate.x], [111, p.maxRate.y], [112, p.maxRate.z],
      [120, p.accel.x], [121, p.accel.y], [122, p.accel.z],
      [130, p.travel.x], [131, p.travel.y], [132, p.travel.z],
    ];
    for (const [k, v] of entries) this.settings.set(k, v);
  }

  override start(): void {
    this.send(`\r\n${this.banner()}\r\n`);
  }

  private banner(): string {
    return this.flavor === "grblhal" ? "GrblHAL 1.1f ['$' or '$HELP' for help]" : "Grbl 1.1h ['$' for help]";
  }

  protected listener(): MachineListener {
    return {
      message: (text) => this.line(`[MSG:${text}]`),
      alarm: (a) => this.line(`ALARM:${a.code}`),
      probe: (p, hit) => this.line(`[PRB:${f3(p.x)},${f3(p.y)},${f3(p.z)}:${hit ? 1 : 0}]`),
      reset: () => {
        this.pendingBytes = 0;
        this.buf = "";
      },
    };
  }

  private line(s: string): void {
    this.send(s + "\r\n");
  }

  receive(data: Uint8Array): void {
    this.stats.bytesIn += data.length;
    for (const byte of data) {
      if (this.realtime(byte)) continue;
      if (byte === 0x0a || byte === 0x0d) {
        if (byte === 0x0a || this.buf.length > 0) {
          const text = this.buf;
          this.buf = "";
          if (byte === 0x0d) continue; // wait for \n (CRLF) — handled on \n below
          this.handleLine(text);
        }
        continue;
      }
      this.buf += String.fromCharCode(byte);
      if (this.pendingBytes + this.buf.length > this.machine.preset.rxBufferBytes) this.stats.rxOverflows++;
    }
    this.kick();
  }

  private realtime(b: number): boolean {
    const m = this.machine;
    switch (b) {
      case 0x3f: // ?
        this.line(this.status());
        return true;
      case 0x21: // !
        m.feedHold();
        return true;
      case 0x7e: // ~
        m.cycleStart();
        this.kick();
        return true;
      case 0x18: // Ctrl-X
        m.softReset();
        this.pendingBytes = 0;
        this.buf = "";
        this.start();
        if (m.alarm) this.line("[MSG:'$H'|'$X' to unlock]");
        return true;
      case 0x85:
        m.jogCancel();
        return true;
      case 0x90:
        m.setFeedOverride(100);
        return true;
      case 0x91:
        m.setFeedOverride(m.overrides.feed + 10);
        return true;
      case 0x92:
        m.setFeedOverride(m.overrides.feed - 10);
        return true;
      case 0x93:
        m.setFeedOverride(m.overrides.feed + 1);
        return true;
      case 0x94:
        m.setFeedOverride(m.overrides.feed - 1);
        return true;
      case 0x95:
        m.setRapidOverride(100);
        return true;
      case 0x96:
        m.setRapidOverride(50);
        return true;
      case 0x97:
        m.setRapidOverride(25);
        return true;
      case 0x99:
        m.setSpindleOverride(100);
        return true;
      case 0x9a:
        m.setSpindleOverride(m.overrides.spindle + 10);
        return true;
      case 0x9b:
        m.setSpindleOverride(m.overrides.spindle - 10);
        return true;
      default:
        return b >= 0x80; // other extended real-time bytes are ignored
    }
  }

  private handleLine(raw: string): void {
    const text = raw.trim();
    this.stats.linesIn++;
    const size = raw.length + 1;
    this.pendingBytes += size;
    const ack = (reply: string[]) => {
      this.pendingBytes = Math.max(0, this.pendingBytes - size);
      for (const r of reply) this.line(r);
    };
    // Queries/settings run in line order (after earlier lines are accepted), like Grbl's parser.
    const done = (reply: () => string[]) => this.machine.submitFn(() => ack(reply()));
    const upper = text.toUpperCase();
    if (upper === "$$") return done(() => [...[...this.settings].map(([k, v]) => "$" + k + "=" + v), "ok"]);
    if (upper === "$#") return done(() => [...this.offsets(), "ok"]);
    if (upper === "$G") return done(() => ["[GC:" + this.machine.parserState() + "]", "ok"]);
    if (upper === "$I") return done(() => [...this.buildInfo(), "ok"]);
    if (upper === "$N") return done(() => ["$N0=", "$N1=", "ok"]);
    const set = /^\$(\d+)=([-\d.]+)$/.exec(text);
    if (set) {
      const k = Number(set[1]);
      const v = Number(set[2]);
      return done(() => {
        this.settings.set(k, v);
        if (k === 20) this.machine.preset.softLimits = v !== 0;
        if (k === 21) this.machine.preset.hardLimits = v !== 0;
        return ["ok"];
      });
    }
    this.machine.submit(text, (r) => {
      if (r.ok) ack(["ok"]);
      else ack(["error:" + r.code]);
    });
  }

  private offsets(): string[] {
    const m = this.machine;
    const v = (p: { x: number; y: number; z: number }) => f3(p.x) + "," + f3(p.y) + "," + f3(p.z);
    const out = m.wcs.map((w, i) => "[G" + (54 + i) + ":" + v(w) + "]");
    const pr = m.probeResult;
    out.push("[G28:0.000,0.000,0.000]", "[G30:0.000,0.000,0.000]", "[G92:0.000,0.000,0.000]");
    out.push("[TLO:" + f3(m.tlo) + "]");
    out.push("[PRB:" + v(pr?.pos ?? { x: 0, y: 0, z: 0 }) + ":" + (pr?.hit ? 1 : 0) + "]");
    return out;
  }

  private buildInfo(): string[] {
    const p = this.machine.preset;
    const ver = this.flavor === "grblhal" ? "1.1f.20250101" : "1.1h.20190825";
    return [
      "[VER:" + ver + ":fab_mill-sim " + p.id + "]",
      "[OPT:VNMZL," + p.plannerBlocks + "," + p.rxBufferBytes + "]",
      ...(this.flavor === "grblhal" ? ["[NEWOPT:ATC,TC,SED]", "[FIRMWARE:grblHAL (fab_mill simulator)]"] : []),
    ];
  }

  status(): string {
    const s = this.machine.snapshot();
    let state = s.state;
    if (state === "Tool" && this.machine.preset.atc.enabled) state = "Run";
    const pins: string[] = [];
    const acc = [s.spindleDir === 3 ? "S" : s.spindleDir === 4 ? "C" : "", s.outputs.flood ? "F" : "", s.outputs.mist ? "M" : ""].join("");
    const parts = [
      state,
      `MPos:${f3(s.mpos.x)},${f3(s.mpos.y)},${f3(s.mpos.z)}`,
      `Bf:${s.plannerFree},${Math.max(0, this.machine.preset.rxBufferBytes - this.pendingBytes)}`,
      `FS:${Math.round(s.feedRate)},${Math.round(s.spindleRpm)}`,
      `WCO:${f3(s.wco.x)},${f3(s.wco.y)},${f3(s.wco.z)}`,
      `Ov:${s.overrides.feed},${s.overrides.rapid},${s.overrides.spindle}`,
    ];
    if (acc) parts.push(`A:${acc}`);
    if (pins.length) parts.push(`Pn:${pins.join("")}`);
    if (this.flavor === "grblhal") parts.push(`T:${s.tool}`);
    return `<${parts.join("|")}>`;
  }

  errorText(code: number): string {
    return ERROR_TEXT[code] ?? "unknown";
  }
}
