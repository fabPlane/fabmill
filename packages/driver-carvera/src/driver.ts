/**
 * CarveraDriver: Makera Carvera / Carvera Air over either wire mode:
 *  - "makera": 0x8668 frames; one command per 0xA2 frame (no newline), real-time bytes in 0xA1;
 *    replies in 0x81 (status), 0x90 (console text, reassembled on newline), 0x83/0x84 (listings).
 *  - "text":   legacy Smoothie mode; `line\n`, raw real-time bytes, listings end with EOT 0x04.
 * Streaming is ping-pong: one line in flight, wait for "ok" / "error:..." (the stock app uploads
 * and plays files instead; live streaming is unverified on real hardware).
 *
 * Coordinate frame: capabilities report the SIMULATOR frame (X 0..worksize_x, Y 0..worksize_y,
 * Z -zTravel..0). Real Carvera firmware reports a negative machine frame; TODO(hardware): add a
 * frame mapping once checked against a real machine.
 */
import {
  BaseDriver,
  LineSplitter,
  ToolError,
  assertPointWithinTravel,
  assertProgramWithinLimits,
  bytesToString,
  cleanLine,
  sleep,
  throwIfAborted,
  type JogRequest,
  type MachineDriver,
  type RunOptions,
  type Transport,
} from "@fab-mill/core";
import type {
  Capabilities,
  JobResult,
  MachineInfo,
  MachineStatus,
  OutputName,
  Vec3,
} from "@fab-mill/protocol";
import { FrameDecoder, FrameType, encodeFrame } from "./frame";
import { assertNotDangerous } from "./safety";
import { parseAlarmLine, parseCarveraStatus, parseModelReply, parseVersionReply } from "./status";

export type CarveraWireMode = "makera" | "text";

export interface CarveraDriverOptions {
  /** Wire mode; "auto" (default) runs the `echo echo` probe. */
  mode?: "auto" | CarveraWireMode;
  /** Status poll period in ms (default 300; 0 disables polling). */
  pollIntervalMs?: number;
  /**
   * How long an ordinary command may wait for its "ok" (default 30 s) while the machine is silent or
   * idle. A machine that keeps reporting it is busy or held is waited for, e.g. a paused job. Long
   * cycles get at least 5 min.
   */
  commandTimeoutMs?: number;
  /** Permit M498.2, config-default, firmware uploads, M885/M887 (default false). */
  allowDangerous?: boolean;
}

/** Real-time bytes (CTRL_SINGLE). */
export const REALTIME = { STATUS: 0x3f, HOLD: 0x21, RESUME: 0x7e, RESET: 0x18 } as const;

/** Per-model defaults when the machine does not report its work size. Z travel is an estimate. */
const MODEL_DEFAULTS: Record<string, { x: number; y: number; z: number; vacuum: boolean; slots: number }> = {
  C1: { x: 340, y: 240, z: 130, vacuum: true, slots: 6 },
  // Carvera Air: M801 drives the PSU fan, not a vacuum. Sizes are estimates.
  CA1: { x: 300, y: 200, z: 80, vacuum: false, slots: 4 },
};

/** A status report older than this does not show that the machine is alive. */
const STATUS_FRESH_MS = 2000;
const NOT_BUSY = new Set<MachineStatus["state"]>(["idle", "alarm", "disconnected"]);
const LONG_TIMEOUT_MS = 300_000;
/** Lines whose "ok" only arrives after a long synchronous cycle. */
const LONG_RE = /^\s*(\$H|M0*6\b|M49[015]|G0*28|G0*30|G38|G32|M999|M600)/i;

type Expect = "ok" | "listing" | ((line: string) => boolean);

interface Pending {
  line: string;
  expect: Expect;
  lines: string[];
  resolve: (lines: string[]) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout> | undefined;
}

/** Console commands that answer with a line instead of "ok" (simulator and stock firmware). */
function consoleExpect(line: string): Expect {
  const cmd = line.trim().split(/\s+/)[0]!.toLowerCase();
  switch (cmd) {
    case "version":
    case "model":
    case "ftype":
    case "time":
      return (l) => new RegExp(`^${cmd}\\s*=`, "i").test(l);
    case "echo":
      return (l) => /^echo:/i.test(l);
    case "diagnose":
      return (l) => l.startsWith("{");
    case "config-get-all":
    case "ls":
    case "cat":
    case "wlan":
      return "listing";
    default:
      return "ok";
  }
}

export class CarveraDriver extends BaseDriver implements MachineDriver {
  readonly id = "carvera";
  readonly options: Required<CarveraDriverOptions>;
  private wire: CarveraWireMode | "detect" = "detect";
  private decoder = new FrameDecoder();
  private text = new LineSplitter();
  private listing: string[] | null = null;
  private pending: Pending | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  private statusWaiters: Array<(s: MachineStatus) => void> = [];
  private lastStatus: MachineStatus | null = null;
  /** When the machine last reported status, and last reported motion or a hold. */
  private statusAt = 0;
  private busyAt = 0;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private unsubs: Array<() => void> = [];
  private echoSeen = false;
  private connected = false;

  constructor(
    readonly transport: Transport,
    options: CarveraDriverOptions = {},
  ) {
    super();
    this.options = {
      mode: options.mode ?? "auto",
      pollIntervalMs: options.pollIntervalMs ?? 300,
      commandTimeoutMs: options.commandTimeoutMs ?? 30_000,
      allowDangerous: options.allowDangerous ?? false,
    };
  }

  /** Detected wire mode (null before connect). */
  get wireMode(): CarveraWireMode | null {
    return this.wire === "detect" ? null : this.wire;
  }

  /** Last status seen (from the poll or an explicit status()). */
  get lastKnownStatus(): MachineStatus | null {
    return this.lastStatus;
  }

  protected override gcodeDialect(): "grbl" | "carvera" {
    return "carvera";
  }

  // ---------------------------------------------------------------------------------------
  // Connection
  // ---------------------------------------------------------------------------------------

  async connect(opts: { signal?: AbortSignal } = {}): Promise<MachineInfo> {
    if (!this.transport.isOpen) await this.transport.open();
    this.unsubs.push(this.transport.onData((c) => this.onData(c)));
    this.unsubs.push(this.transport.onClose(() => this.teardown(new ToolError("unavailable", "transport closed"))));
    try {
      this.wire = this.options.mode === "auto" ? await this.detectMode(opts.signal) : this.options.mode;
      this.connected = true;
      throwIfAborted(opts.signal);
      const versionLines = await this.request("version", consoleExpect("version"), 3000);
      const firmware = versionLines.map(parseVersionReply).find((v) => v !== null) ?? undefined;
      const modelLines = await this.request("model", consoleExpect("model"), 3000);
      const model = modelLines.map(parseModelReply).find((m) => m !== null) ?? null;
      const config = await this.readConfig().catch(() => new Map<string, string>());
      throwIfAborted(opts.signal);
      const caps = this.buildCapabilities(model?.model ?? "C1", model?.hasAtc ?? true, config);
      this.machineInfo = {
        driver: this.id,
        model: `Carvera ${model?.model ?? "unknown"}`,
        ...(firmware ? { firmware } : {}),
        protocol: this.wire === "makera" ? "makera" : "text",
        capabilities: caps,
      };
      await this.status();
      this.startPoll();
      return this.machineInfo;
    } catch (err) {
      this.teardown(err instanceof Error ? err : new Error(String(err)));
      throw err;
    }
  }

  async disconnect(): Promise<void> {
    this.teardown(new ToolError("unavailable", "disconnected"));
    if (this.transport.isOpen) await this.transport.close();
  }

  private teardown(err: Error): void {
    this.stopPoll();
    this.connected = false;
    this.failPending(err);
    for (const u of this.unsubs.splice(0)) u();
  }

  /** Drain, then `echo echo\n` up to 3 times 100 ms apart; "echo" back → text mode. */
  private async detectMode(signal?: AbortSignal): Promise<CarveraWireMode> {
    this.wire = "detect";
    this.echoSeen = false;
    await sleep(50, signal); // drain stale bytes (discarded while detecting)
    this.text.reset();
    this.decoder.reset();
    for (let i = 0; i < 3; i++) {
      await this.transport.write("echo echo\n");
      await sleep(100, signal);
      if (this.echoSeen) break;
    }
    const mode: CarveraWireMode = this.echoSeen ? "text" : "makera";
    this.text.reset();
    this.decoder.reset();
    return mode;
  }

  private async readConfig(): Promise<Map<string, string>> {
    const lines = await this.request("config-get-all -e", "listing", 3000);
    const out = new Map<string, string>();
    for (const l of lines) {
      const m = /^\s*([\w.]+)\s*[=\s]\s*(.*?)\s*$/.exec(l);
      if (m) out.set(m[1]!, m[2]!);
    }
    return out;
  }

  private buildCapabilities(model: string, hasAtc: boolean, config: Map<string, string>): Capabilities {
    const d = MODEL_DEFAULTS[model.toUpperCase()] ?? MODEL_DEFAULTS.C1!;
    const num = (k: string, fallback: number) => {
      const v = Number(config.get(k));
      return Number.isFinite(v) && v > 0 ? v : fallback;
    };
    const wx = num("coordinate.worksize_x", d.x);
    const wy = num("coordinate.worksize_y", d.y);
    return {
      axes: ["x", "y", "z"],
      travel: { x: { min: 0, max: wx }, y: { min: 0, max: wy }, z: { min: -d.z, max: 0 } },
      hasAtc,
      toolSlots: hasAtc ? d.slots : 0,
      hasSurfaceProbe: true,
      hasToolSetter: true,
      hasAutolevel: true,
      hasCamera: false,
      hasVacuum: d.vacuum,
      hasAirBlast: true,
      hasLight: true,
      spindle: { minRpm: 0, maxRpm: 15000 },
      maxFeedMmMin: 3000,
      flags: [this.wire === "makera" ? "binary-framing" : "text-mode", "ping-pong-streaming", "simulator-frame"],
    };
  }

  // ---------------------------------------------------------------------------------------
  // Wire I/O
  // ---------------------------------------------------------------------------------------

  private writeLine(line: string): Promise<void> {
    if (this.wire === "makera") return this.transport.write(encodeFrame(FrameType.CTRL_MULTI, line));
    return this.transport.write(line + "\n");
  }

  private writeRealtime(byte: number): Promise<void> {
    if (!this.transport.isOpen) return Promise.resolve();
    const data = this.wire === "makera" ? encodeFrame(FrameType.CTRL_SINGLE, Uint8Array.of(byte)) : Uint8Array.of(byte);
    return this.transport.write(data).catch(() => undefined);
  }

  private onData(chunk: Uint8Array): void {
    if (this.wire === "makera") {
      for (const f of this.decoder.push(chunk)) this.onFrame(f.type, f.payload);
      return;
    }
    // text / detect: EOT (0x04) ends a listing, CAN (0x16) aborts it.
    let start = 0;
    for (let i = 0; i < chunk.length; i++) {
      const b = chunk[i]!;
      if (b !== 0x04 && b !== 0x16) continue;
      for (const l of this.text.push(chunk.subarray(start, i))) this.onLine(l);
      this.finishListing(b === 0x16 ? "listing aborted by machine (CAN)" : null);
      start = i + 1;
    }
    for (const l of this.text.push(chunk.subarray(start))) this.onLine(l);
  }

  private onFrame(type: number, payload: Uint8Array): void {
    const text = bytesToString(payload.filter((b) => b !== 0));
    switch (type) {
      case FrameType.STATUS_RES:
        this.onStatusLine(text.trim());
        return;
      case FrameType.DIAG_RES:
        this.onLine(text.trim());
        return;
      case FrameType.NORMAL_INFO:
        for (const l of this.text.push(text)) this.onLine(l);
        return;
      case FrameType.LOAD_INFO:
        for (const l of text.split("\n")) if (l.trim()) (this.listing ??= []).push(l.replace(/\r$/, ""));
        return;
      case FrameType.LOAD_FINISH:
        this.finishListing(null);
        return;
      case FrameType.LOAD_ERROR:
        this.finishListing(text.trim() || "listing error");
        return;
      default:
        this.emit({ type: "message", level: "warn", text: `unexpected makera frame type 0x${type.toString(16)}` });
    }
  }

  private finishListing(error: string | null): void {
    const lines = this.listing ?? [];
    this.listing = null;
    const p = this.pending;
    if (!p || p.expect !== "listing") return;
    if (error) this.settle(new ToolError("unavailable", error));
    else {
      p.lines.push(...lines);
      this.settle(null);
    }
  }

  private onLine(raw: string): void {
    const line = raw.replace(/\0/g, "").trim();
    if (!line) return;
    if (this.wire === "detect") {
      if (/echo/i.test(line)) this.echoSeen = true;
      return;
    }
    if (line.startsWith("<")) return this.onStatusLine(line);
    const p = this.pending;
    if (p?.expect === "listing" && this.wire === "text") {
      (this.listing ??= []).push(line);
      return;
    }
    if (/^ok\b/i.test(line)) {
      if (p?.expect === "ok") this.settle(null);
      return;
    }
    if (/^error/i.test(line)) {
      if (p) this.settle(new ToolError("invalid_args", `${p.line}: ${line}`, { reply: line }));
      else this.emit({ type: "message", level: "error", text: line });
      return;
    }
    const alarm = parseAlarmLine(line);
    if (alarm) {
      this.emit({ type: "alarm", code: alarm.code, message: alarm.message });
      if (p) this.settle(new ToolError("precondition", `ALARM ${alarm.code}: ${alarm.message}`, { alarm }));
      return;
    }
    if (p) {
      p.lines.push(line);
      if (typeof p.expect === "function" && p.expect(line)) this.settle(null);
    }
    this.emit({ type: "message", level: /^(tool change|pause)/i.test(line) ? "warn" : "info", text: line });
  }

  private onStatusLine(line: string): void {
    const parsed = parseCarveraStatus(line);
    if (!parsed) return;
    const { extras: _extras, ...status } = parsed;
    this.lastStatus = status;
    this.statusAt = Date.now();
    if (!NOT_BUSY.has(status.state)) this.busyAt = this.statusAt;
    for (const w of this.statusWaiters.splice(0)) w(status);
    this.emit({ type: "status", status });
  }

  private settle(err: Error | null): void {
    const p = this.pending;
    if (!p) return;
    this.pending = null;
    clearTimeout(p.timer);
    if (err) p.reject(err);
    else p.resolve(p.lines);
  }

  private failPending(err: Error): void {
    this.listing = null;
    this.settle(err);
  }

  /** Serialise: one command in flight. */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  /** Send one command line and wait for its completion (ok / matched reply / listing end). */
  private request(line: string, expect: Expect = "ok", timeoutMs?: number): Promise<string[]> {
    return this.exclusive(
      () =>
        new Promise<string[]>((resolve, reject) => {
          if (!this.transport.isOpen) return reject(new ToolError("unavailable", "carvera: transport is closed"));
          const ms = timeoutMs ?? (LONG_RE.test(line) ? Math.max(LONG_TIMEOUT_MS, this.options.commandTimeoutMs) : this.options.commandTimeoutMs);
          const p: Pending = { line, expect, lines: [], resolve, reject, timer: undefined };
          const arm = () => {
            const armedAt = Date.now();
            p.timer = setTimeout(() => {
              if (this.pending !== p) return;
              // Still answering, and working or held since the timer started: the "ok" is only queued.
              if (expect === "ok" && Date.now() - this.statusAt < STATUS_FRESH_MS && this.busyAt >= armedAt) return arm();
              this.settle(new ToolError("unavailable", `carvera: timeout waiting for reply to "${line}"`));
            }, ms);
          };
          arm();
          this.pending = p;
          if (expect === "listing") this.listing = [];
          this.writeLine(line).catch((e: unknown) => this.settle(e instanceof Error ? e : new Error(String(e))));
        }),
    );
  }

  private assertConnected(): void {
    if (!this.connected) throw new ToolError("precondition", "carvera: not connected");
  }

  // ---------------------------------------------------------------------------------------
  // Status
  // ---------------------------------------------------------------------------------------

  async status(): Promise<MachineStatus> {
    if (!this.transport.isOpen) return this.lastStatus ?? { ...emptyDisconnected() };
    const wait = new Promise<MachineStatus>((resolve, reject) => {
      const timer = setTimeout(() => {
        const i = this.statusWaiters.indexOf(done);
        if (i >= 0) this.statusWaiters.splice(i, 1);
        reject(new ToolError("unavailable", "carvera: no status reply"));
      }, 2000);
      const done = (s: MachineStatus) => {
        clearTimeout(timer);
        resolve(s);
      };
      this.statusWaiters.push(done);
    });
    await this.writeRealtime(REALTIME.STATUS);
    return wait;
  }

  private startPoll(): void {
    this.stopPoll();
    if (this.options.pollIntervalMs <= 0) return;
    const t = setInterval(() => {
      if (this.transport.isOpen) void this.writeRealtime(REALTIME.STATUS);
    }, this.options.pollIntervalMs);
    (t as unknown as { unref?: () => void }).unref?.();
    this.pollTimer = t;
  }

  /** Stop the background status poll (also done by disconnect()). */
  stopPoll(): void {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
  }

  /** Work offset = MPos − WPos from the last status (zero if none yet). */
  private workOffset(): Vec3 {
    const s = this.lastStatus;
    if (!s) return { x: 0, y: 0, z: 0 };
    return { x: s.mpos.x - s.wpos.x, y: s.mpos.y - s.wpos.y, z: s.mpos.z - s.wpos.z };
  }

  // ---------------------------------------------------------------------------------------
  // Machine actions
  // ---------------------------------------------------------------------------------------

  async sendCommand(line: string): Promise<string[]> {
    this.assertConnected();
    assertNotDangerous([line], this.options.allowDangerous);
    const trimmed = line.trim();
    if (trimmed === "?") return [JSON.stringify(await this.status())];
    return this.request(trimmed, consoleExpect(trimmed));
  }

  async home(): Promise<void> {
    this.assertConnected();
    await this.request("$H");
    await this.status();
  }

  async unlock(): Promise<void> {
    this.assertConnected();
    const halted = this.lastStatus?.alarm !== undefined;
    await this.request("$X");
    if (halted) await this.request("M999");
    await this.status();
  }

  async jog(req: JogRequest): Promise<void> {
    this.assertConnected();
    if (!(req.feed > 0)) throw new ToolError("invalid_args", "jog feed must be > 0");
    const axes = (["x", "y", "z"] as const).filter((a) => req[a] !== undefined);
    if (axes.length === 0) return;
    const st = await this.status();
    const target: Partial<Vec3> = {};
    for (const a of axes) target[a] = req.mode === "absolute" ? req[a]! : st.mpos[a] + req[a]!;
    assertPointWithinTravel(target, this.capabilities().travel);
    const words = axes.map((a) => `${a.toUpperCase()}${fmt(req[a]!)}`).join(" ");
    if (req.mode === "absolute") {
      await this.request(`G53 G1 ${words} F${fmt(req.feed)}`);
      return;
    }
    try {
      await this.request(`G91 G1 ${words} F${fmt(req.feed)}`);
    } finally {
      await this.request("G90");
    }
  }

  async setWorkOrigin(axes: Partial<Vec3>): Promise<void> {
    this.assertConnected();
    const words = (["x", "y", "z"] as const)
      .filter((a) => axes[a] !== undefined)
      .map((a) => `${a.toUpperCase()}${fmt(axes[a]!)}`);
    if (words.length === 0) return;
    await this.request(`G10 L20 P1 ${words.join(" ")}`);
    await this.status();
  }

  async toolChange(tool: number): Promise<void> {
    this.assertConnected();
    if (!Number.isInteger(tool)) throw new ToolError("invalid_args", "tool must be an integer");
    await this.request(`M6 T${tool}`);
  }

  async spindle(rpm: number): Promise<void> {
    this.assertConnected();
    if (rpm < 0 || !Number.isFinite(rpm)) throw new ToolError("invalid_args", "rpm must be >= 0");
    await this.request(rpm > 0 ? `M3 S${Math.round(rpm)}` : "M5");
  }

  async setOutput(name: OutputName, on: boolean): Promise<void> {
    this.assertConnected();
    const codes: Record<OutputName, [string, string]> = {
      vacuum: ["M801", "M802"],
      light: ["M821", "M822"],
      air: ["M7", "M9"],
    };
    await this.request(codes[name][on ? 0 : 1]);
  }

  async feedHold(): Promise<void> {
    await this.writeRealtime(REALTIME.HOLD);
  }

  async resume(): Promise<void> {
    await this.writeRealtime(REALTIME.RESUME);
  }

  async abort(): Promise<void> {
    await this.writeRealtime(REALTIME.RESET);
    this.failPending(new ToolError("cancelled", "aborted"));
  }

  // ---------------------------------------------------------------------------------------
  // Programs
  // ---------------------------------------------------------------------------------------

  async runProgram(lines: string[], opts: RunOptions = {}): Promise<JobResult> {
    this.assertConnected();
    const started = Date.now();
    assertNotDangerous(lines, this.options.allowDangerous);
    const caps = this.capabilities();
    if (!opts.skipLimitCheck) assertProgramWithinLimits(lines, caps.travel, { workOffset: this.workOffset() });
    throwIfAborted(opts.signal);
    const program = lines.map(cleanLine).filter((l) => l.length > 0);
    const total = program.length;
    const errors: string[] = [];
    let sent = 0;
    let cancelled = false;
    const signal = opts.signal;
    const onAbort = () => this.failPending(new ToolError("cancelled", "job aborted"));
    signal?.addEventListener("abort", onAbort, { once: true });
    const progress = (note?: string) => {
      const fraction = total === 0 ? 1 : sent / total;
      opts.onProgress?.({ fraction, linesSent: sent, linesTotal: total, ...(note ? { note } : {}) });
      if (opts.jobId) this.emit({ type: "progress", jobId: opts.jobId, fraction, ...(note ? { note } : {}) });
    };
    try {
      for (const line of program) {
        throwIfAborted(signal);
        await this.request(line);
        sent++;
        progress();
      }
      await this.waitForIdle(signal);
    } catch (err) {
      if (err instanceof ToolError && err.code === "cancelled") cancelled = true;
      else errors.push(err instanceof Error ? err.message : String(err));
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
    if (cancelled) await this.cancelMotion();
    return { ok: errors.length === 0 && !cancelled, linesSent: sent, linesTotal: total, errors, cancelled, durationMs: Date.now() - started };
  }

  /** Feed hold, short pause for deceleration, then Ctrl-X (flushes the planner). */
  private async cancelMotion(): Promise<void> {
    await this.writeRealtime(REALTIME.HOLD);
    await sleep(100);
    await this.writeRealtime(REALTIME.RESET);
    this.failPending(new ToolError("cancelled", "job aborted"));
  }

  /** Poll status until the machine is Idle (fails on Alarm). */
  async waitForIdle(signal?: AbortSignal): Promise<void> {
    for (;;) {
      throwIfAborted(signal);
      const s = await this.status();
      if (s.state === "idle") return;
      if (s.state === "alarm") throw new ToolError("precondition", `machine alarm: ${s.alarm ?? "alarm"}`);
      await sleep(Math.min(100, Math.max(10, this.options.pollIntervalMs || 50)), signal);
    }
  }
}

function emptyDisconnected(): MachineStatus {
  return { state: "disconnected", mpos: { x: 0, y: 0, z: 0 }, wpos: { x: 0, y: 0, z: 0 }, feed: 0, spindleRpm: 0 };
}

function fmt(n: number): string {
  return Number(n.toFixed(4)).toString();
}
