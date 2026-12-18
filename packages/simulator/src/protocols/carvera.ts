/**
 * Carvera (Smoothieware fork) dialect, in both wire modes of the Carvera framed protocol:
 *  - "text": newline-terminated commands, single raw real-time bytes, "<...>" status replies.
 *  - "makera": everything wrapped in 0x8668 frames (0xA1 real-time, 0xA2 command line in;
 *    0x81 status, 0x90 console text out). Raw bytes outside frames are ignored, so the stock
 *    "echo echo" mode probe gets no answer in framed mode.
 * M485.1 / M485.2 switch modes at runtime; M485 reports the mode.
 */
import { bytesToString, LineSplitter } from "@fab-mill/core";
import type { SimulatorHost } from "../host";
import type { MachineListener, VirtualMachine } from "../machine";
import { MAKERA, MakeraFrameDecoder, encodeMakeraFrame } from "./makera-frame";
import { ProtocolSession, f3, f4, type ByteSink } from "./session";

export type CarveraMode = "text" | "makera";

const enc = new TextEncoder();
const VERSION = "1.0.9-fabmill-sim";
const CONSOLE = new Set(["echo", "version", "model", "ftype", "time", "diagnose", "config-get-all"]);

export class CarveraSession extends ProtocolSession {
  private lines = new LineSplitter();
  private decoder: MakeraFrameDecoder;

  constructor(
    machine: VirtualMachine,
    host: SimulatorHost,
    send: ByteSink,
    public mode: CarveraMode = "makera",
    opts: { strictCrc?: boolean } = {},
  ) {
    super(machine, host, send);
    this.decoder = new MakeraFrameDecoder(opts.strictCrc ?? true);
  }

  protected listener(): MachineListener {
    return {
      message: (text) => this.info(text),
      alarm: (a) => this.info(`ALARM:${a.halt} ${a.text}`),
      probe: (p, hit) => this.info(`[PRB:${f3(p.x)},${f3(p.y)},${f3(p.z)}:${hit ? 1 : 0}]`),
    };
  }

  /** Console text to the host (0x90 frames in makera mode). */
  private info(text: string): void {
    if (this.mode === "makera") this.send(encodeMakeraFrame(MAKERA.NORMAL_INFO, enc.encode(text + "\n")));
    else this.send(text + "\n");
  }

  private statusOut(): void {
    const s = this.status();
    if (this.mode === "makera") this.send(encodeMakeraFrame(MAKERA.STATUS_RES, enc.encode(s + "\n")));
    else this.send(s + "\n");
  }

  receive(data: Uint8Array): void {
    this.stats.bytesIn += data.length;
    if (this.mode === "makera") {
      for (const fr of this.decoder.push(data)) this.frame(fr.type, fr.payload);
      this.stats.badCrc = this.decoder.badCrc;
      this.stats.badFrames = this.decoder.badFrames;
    } else {
      const textBytes: number[] = [];
      for (const b of data) {
        if (b === 0x3f || b === 0x21 || b === 0x7e || b === 0x18) {
          // Real-time only when not part of a command line (e.g. "M5 ?" is unusual) — Smoothie
          // treats a lone "?" as status; we treat these bytes as real-time when no line is open.
          if (this.lines.pending.length === 0) {
            this.realtime(b);
            continue;
          }
        }
        textBytes.push(b);
      }
      for (const l of this.lines.push(Uint8Array.from(textBytes))) this.command(l);
    }
    this.kick();
  }

  private frame(type: number, payload: Uint8Array): void {
    if (type === MAKERA.CTRL_SINGLE && payload.length >= 1) this.realtime(payload[0]!);
    else if (type === MAKERA.CTRL_MULTI) this.command(bytesToString(payload).replace(/\n$/, ""));
    else this.info(`error: unsupported frame type 0x${type.toString(16)}`);
  }

  private realtime(b: number): void {
    const m = this.machine;
    if (b === 0x3f) this.statusOut();
    else if (b === 0x21) m.feedHold();
    else if (b === 0x7e) m.cycleStart();
    else if (b === 0x18) {
      m.softReset();
      this.lines.reset();
    }
  }

  private command(raw: string): void {
    const text = raw.trim();
    this.stats.linesIn++;
    if (text === "") return this.info("ok");
    const lc = text.split(/\s+/)[0]!.toLowerCase();
    if (CONSOLE.has(lc) || /^m485(\.\d)?$/.test(lc)) {
      // Console commands are answered in line order, after earlier G-code was accepted.
      this.machine.submitFn(() => this.consoleCommand(text));
      return;
    }
    this.machine.submit(text, (r) => {
      if (r.ok) this.info("ok");
      else this.info("error:" + r.code + " " + r.message);
    });
  }

  private consoleCommand(text: string): void {
    const [cmd, ...args] = text.split(/\s+/);
    const lc = cmd!.toLowerCase();
    switch (lc) {
      case "echo":
        return this.info(`echo: ${args.join(" ")}`);
      case "version":
        return this.info(`version = ${VERSION}`);
      case "model": {
        const atc = this.machine.preset.atc.enabled ? 4 : 0;
        return this.info(`model = C1, 1, ${atc}, 0`);
      }
      case "ftype":
        return this.info("ftype = none");
      case "time":
        return this.info(`time = ${Math.floor(Date.now() / 1000)}`);
      case "diagnose": {
        const d = `{E:0,0,0,0,0,0|P:${this.machine.probeResult?.hit ? 1 : 0},0|A:0,${this.machine.currentTool > 0 ? 1 : 0}|I:0|RSSI:0}`;
        if (this.mode === "makera") this.send(encodeMakeraFrame(MAKERA.DIAG_RES, enc.encode(d + "\n")));
        else this.info(d);
        return;
      }
      case "config-get-all": {
        const p = this.machine.preset;
        const kv = [
          `coordinate.worksize_x ${p.travel.x}`,
          `coordinate.worksize_y ${p.travel.y}`,
          `soft_endstop.enable ${p.softLimits}`,
          `atc.enable ${p.atc.enabled}`,
        ];
        if (this.mode === "makera") {
          for (const l of kv) this.send(encodeMakeraFrame(MAKERA.LOAD_INFO, enc.encode(l + "\n")));
          this.send(encodeMakeraFrame(MAKERA.LOAD_FINISH, new Uint8Array()));
        } else {
          for (const l of kv) this.info(l);
          this.send(new Uint8Array([0x04]));
        }
        return;
      }
    }
    if (/^m485(\.\d)?$/i.test(cmd!)) {
      if (lc === "m485.1") {
        this.info("ok");
        this.mode = "text";
        return;
      }
      if (lc === "m485.2") {
        this.info("ok");
        this.mode = "makera";
        return;
      }
      this.info(`protocol = ${this.mode === "makera" ? "makera" : "smoothie"}`);
      this.info("ok");
    }
  }

  status(): string {
    const s = this.machine.snapshot();
    const vac = s.outputs.vacuum ? 1 : 0;
    const air = s.outputs.air ? 1 : 0;
    const parts = [
      s.state.startsWith("Hold") ? "Pause" : s.state,
      `MPos:${f4(s.mpos.x)},${f4(s.mpos.y)},${f4(s.mpos.z)},0.0000,0.0000`,
      `WPos:${f4(s.wpos.x)},${f4(s.wpos.y)},${f4(s.wpos.z)},0.0000,0.0000`,
      `F:${f3(s.feedRate)},${f3(s.feedCommanded)},${s.overrides.feed}`,
      `S:${Math.round(s.spindleRpm)},${Math.round(s.spindleTarget)},${s.overrides.spindle},${vac},25.0,30.0,${air},0,${s.outputs.extOut ? 1 : 0}`,
      `T:${s.tool},${f3(s.tlo)}`,
      `W:4.10`,
      `L:0,0,0,0,1.0`,
    ];
    if (s.atcState > 0) parts.push(`A:${s.atcState}`);
    if (s.alarm) parts.push(`H:${s.alarm.halt}`);
    parts.push(`C:1,${this.machine.preset.atc.enabled ? 4 : 0},${s.units === "inch" ? 1 : 0},${s.absolute ? 1 : 0}`);
    return `<${parts.join("|")}>`;
  }
}
