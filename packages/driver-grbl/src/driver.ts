/**
 * Grbl 1.1 / grblHAL driver — the primary v1 target (Teensy 4.1 + grblHAL). Speaks the plain
 * line protocol: every line is acknowledged with "ok" / "error:N"; "<...>" status reports are
 * requested with the "?" real-time byte; "!", "~" and Ctrl-X are real-time feed hold, resume and
 * soft reset. Jobs are streamed with Grbl's character-counting scheme (keep the controller's
 * serial RX buffer full but never overflow it) or, optionally, simple ping-pong.
 */
import type {
  Capabilities,
  JobResult,
  MachineInfo,
  MachineStatus,
  OutputName,
  Travel,
  Vec3,
} from "@fab-mill/protocol";
import {
  assertPointWithinTravel,
  assertProgramWithinLimits,
  BaseDriver,
  cleanLine,
  emptyStatus,
  fmt,
  LineSplitter,
  ToolError,
  type JogRequest,
  type MachineDriver,
  type RunOptions,
  type Transport,
} from "@fab-mill/core";
import {
  GRBL_ALARMS,
  GRBL_ERRORS,
  isStatusLine,
  parseProbe,
  parseStatusLine,
  toMachineStatus,
} from "./status";

export interface GrblDriverOptions {
  /** "char-counting" (default) or "ping-pong". */
  streaming?: "char-counting" | "ping-pong";
  /** RX buffer size in bytes; default: from $I [OPT:...], else 128. */
  rxBufferSize?: number;
  /** Background status poll interval (ms); 0 disables. Default 250. */
  pollIntervalMs?: number;
  /**
   * How long an ordinary command may wait for its "ok" (ms, default 10 s) while the controller is
   * silent or idle. A controller that keeps reporting it is busy or held is waited for: a line can
   * sit in its buffer behind a long cut, a tool change or a paused job. Long cycles ($H, M6, G38,
   * G32) get 10 minutes.
   */
  commandTimeoutMs?: number;
  /** Send Ctrl-X on connect and wait for the welcome banner (default true). */
  resetOnConnect?: boolean;
  /** Override travel envelope (machine coordinates). Default: derived from $130-$132 and $23. */
  travel?: Travel;
  /** Custom tool-change hook (manual tool change UIs). Default: send "M6 T<n>". */
  toolChange?: (tool: number, driver: GrblDriver) => Promise<void>;
}

interface Pending {
  line: string;
  size: number;
  replies: string[];
  resolve: (replies: string[]) => void;
  reject: (err: ToolError) => void;
  timer?: ReturnType<typeof setTimeout>;
}

/** A status report older than this does not show that the controller is alive. */
const STATUS_FRESH_MS = 2000;
const NOT_BUSY = new Set<MachineStatus["state"]>(["idle", "alarm", "disconnected"]);

const LONG_COMMAND = /^\s*(\$H|\$J=|M0?6\b|G38|G32|G28|G30|M0?0\b|M0?1\b|M491)/i;

export class GrblDriver extends BaseDriver implements MachineDriver {
  readonly id = "grbl";
  private splitter = new LineSplitter();
  private pending: Pending[] = [];
  private inFlightBytes = 0;
  private roomWaiters: Array<() => void> = [];
  private statusWaiters: Array<(s: MachineStatus) => void> = [];
  private bannerWaiters: Array<(banner: string) => void> = [];
  private lastStatus: MachineStatus = emptyStatus("disconnected");
  private lastWco: Vec3 = { x: 0, y: 0, z: 0 };
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private offData: (() => void) | null = null;
  private offClose: (() => void) | null = null;
  private rxBuffer = 128;
  private alarmCode: number | null = null;
  /** Bumped on reset/abort so lines still waiting for buffer room are never sent afterwards. */
  private epoch = 0;
  /** When the controller last acknowledged a line, last reported status, and last reported motion or a hold. */
  private ackAt = 0;
  private statusAt = 0;
  private busyAt = 0;
  private jobAbort: ((reason: ToolError) => void) | null = null;
  banner = "";
  settings = new Map<number, number>();
  lastProbe: { pos: Vec3; hit: boolean } | null = null;

  constructor(
    readonly transport: Transport,
    readonly options: GrblDriverOptions = {},
  ) {
    super();
  }

  // ------------------------------------------------------------------ connection

  async connect(): Promise<MachineInfo> {
    if (!this.transport.isOpen) await this.transport.open();
    this.offData = this.transport.onData((c) => this.onData(c));
    this.offClose = this.transport.onClose(() => this.onTransportClosed());
    if (this.options.resetOnConnect ?? true) {
      const banner = this.waitBanner(3000);
      await this.transport.write(new Uint8Array([0x18]));
      await banner;
    }
    const info = await this.sendCommand("$I");
    const opt = info.find((l) => l.startsWith("[OPT:"));
    const ver = info.find((l) => l.startsWith("[VER:"));
    const rx = opt ? Number(opt.slice(5, -1).split(",")[2]) : NaN;
    this.rxBuffer = this.options.rxBufferSize ?? (Number.isFinite(rx) && rx > 0 ? rx : 128);
    for (const l of await this.sendCommand("$$")) {
      const m = /^\$(\d+)=([-\d.]+)/.exec(l);
      if (m) this.settings.set(Number(m[1]), Number(m[2]));
    }
    const caps = this.buildCapabilities(info);
    this.machineInfo = {
      driver: this.id,
      model: ver ? ver.slice(5, -1).split(":").slice(1).join(":") || "grbl" : "grbl",
      firmware: this.banner || (ver ?? "unknown"),
      protocol: this.banner.toLowerCase().includes("grblhal") ? "grblhal" : "grbl",
      capabilities: caps,
    };
    await this.status();
    const poll = this.options.pollIntervalMs ?? 250;
    if (poll > 0) {
      this.pollTimer = setInterval(() => {
        if (this.transport.isOpen) void this.transport.write("?").catch(() => {});
      }, poll);
      (this.pollTimer as { unref?: () => void }).unref?.();
    }
    return this.machineInfo;
  }

  async disconnect(): Promise<void> {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
    this.failAll(new ToolError("cancelled", "disconnected"));
    this.offData?.();
    this.offClose?.();
    this.offData = this.offClose = null;
    if (this.transport.isOpen) await this.transport.close();
    this.lastStatus = emptyStatus("disconnected");
  }

  private onTransportClosed(): void {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
    this.failAll(new ToolError("unavailable", "transport closed"));
  }

  private buildCapabilities(info: string[]): Capabilities {
    const s = (k: number, d: number) => this.settings.get(k) ?? d;
    const homeMask = s(23, 0);
    const axisRange = (bit: number, t: number) =>
      homeMask & bit ? { min: 0, max: t } : { min: -t, max: 0 };
    const travel: Travel = this.options.travel ?? {
      x: axisRange(1, s(130, 200)),
      y: axisRange(2, s(131, 200)),
      z: { min: -s(132, 50), max: 0 },
    };
    const newopt = info.find((l) => l.startsWith("[NEWOPT:")) ?? "";
    const hasAtc = /ATC/.test(newopt);
    return {
      axes: ["x", "y", "z"],
      travel,
      stepsPerMm: { x: s(100, 250), y: s(101, 250), z: s(102, 250) },
      hasAtc,
      toolSlots: hasAtc ? 10 : 0,
      hasSurfaceProbe: true,
      hasToolSetter: hasAtc,
      hasAutolevel: false,
      hasCamera: false,
      hasVacuum: true,
      hasAirBlast: true,
      hasLight: false,
      spindle: { minRpm: s(31, 0), maxRpm: s(30, 1000) },
      maxFeedMmMin: Math.max(s(110, 500), s(111, 500)),
      flags: [this.options.streaming ?? "char-counting", ...(newopt ? ["grblhal"] : [])],
    };
  }

  // ------------------------------------------------------------------ inbound

  private onData(chunk: Uint8Array): void {
    for (const raw of this.splitter.push(chunk)) {
      const line = raw.trim();
      if (!line) continue;
      this.onLine(line);
    }
  }

  private onLine(line: string): void {
    if (line === "ok") return this.settle(null);
    const err = /^error:(\d+)/.exec(line);
    if (err) return this.settle(Number(err[1]));
    if (isStatusLine(line)) {
      const parsed = parseStatusLine(line);
      if (parsed.wco) this.lastWco = parsed.wco;
      const st = toMachineStatus(parsed, this.lastWco);
      if (this.alarmCode !== null && st.state === "alarm") st.alarm = GRBL_ALARMS[this.alarmCode] ?? `alarm ${this.alarmCode}`;
      if (st.state !== "alarm") this.alarmCode = null;
      this.lastStatus = st;
      this.statusAt = Date.now();
      if (!NOT_BUSY.has(st.state)) this.busyAt = this.statusAt;
      const waiters = this.statusWaiters;
      this.statusWaiters = [];
      for (const w of waiters) w(st);
      this.emit({ type: "status", status: st });
      return;
    }
    const alarm = /^ALARM:(\d+)/.exec(line);
    if (alarm) {
      const code = Number(alarm[1]);
      this.alarmCode = code;
      const text = GRBL_ALARMS[code] ?? `alarm ${code}`;
      this.emit({ type: "alarm", code: String(code), message: text });
      this.jobAbort?.(new ToolError("precondition", `ALARM:${code} ${text}`));
      return;
    }
    if (/^(Grbl|GrblHAL)\s/i.test(line)) {
      this.banner = line;
      // A banner means the controller was reset: nothing in flight survives.
      this.failAll(new ToolError("cancelled", "controller reset"));
      const ws = this.bannerWaiters;
      this.bannerWaiters = [];
      for (const w of ws) w(line);
      return;
    }
    const probe = parseProbe(line);
    if (probe) this.lastProbe = probe;
    if (line.startsWith("[MSG:")) this.emit({ type: "message", level: "info", text: line.slice(5, -1) });
    this.pending[0]?.replies.push(line);
  }

  private settle(errorCode: number | null): void {
    const p = this.pending.shift();
    if (!p) return;
    this.ackAt = Date.now();
    if (p.timer) clearTimeout(p.timer);
    this.inFlightBytes = Math.max(0, this.inFlightBytes - p.size);
    const ws = this.roomWaiters;
    this.roomWaiters = [];
    for (const w of ws) w();
    if (errorCode === null) p.resolve(p.replies);
    else {
      const text = GRBL_ERRORS[errorCode] ?? "unknown error";
      p.reject(new ToolError(errorCode === 9 ? "precondition" : "invalid_args", `error:${errorCode} ${text} (line: ${p.line})`, { code: errorCode, line: p.line }));
    }
  }

  private failAll(err: ToolError): void {
    this.epoch++;
    const ps = this.pending;
    this.pending = [];
    this.inFlightBytes = 0;
    for (const p of ps) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(err);
    }
    const ws = this.roomWaiters;
    this.roomWaiters = [];
    for (const w of ws) w();
  }

  private waitBanner(timeoutMs: number): Promise<string> {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new ToolError("unavailable", "no Grbl welcome banner after reset")), timeoutMs);
      this.bannerWaiters.push((b) => {
        clearTimeout(t);
        resolve(b);
      });
    });
  }

  // ------------------------------------------------------------------ outbound

  /** Write one line; resolves with its replies when "ok" arrives. Respects the RX buffer. */
  private async enqueueLine(line: string, timeoutMs?: number): Promise<{ done: Promise<string[]> }> {
    if (!this.transport.isOpen) throw new ToolError("unavailable", "not connected");
    const size = line.length + 1;
    if (size > this.rxBuffer) throw new ToolError("invalid_args", `line longer than the controller RX buffer: ${line}`);
    const pingPong = (this.options.streaming ?? "char-counting") === "ping-pong";
    const epoch = this.epoch;
    while (pingPong ? this.pending.length > 0 : this.inFlightBytes + size > this.rxBuffer) {
      await new Promise<void>((r) => this.roomWaiters.push(r));
      if (epoch !== this.epoch) throw new ToolError("cancelled", "stream reset");
    }
    if (epoch !== this.epoch) throw new ToolError("cancelled", "stream reset");
    let resolve!: (r: string[]) => void;
    let reject!: (e: ToolError) => void;
    const done = new Promise<string[]>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    done.catch(() => {}); // consumers handle it; avoid unhandled rejections after a reset
    const p: Pending = { line, size, replies: [], resolve, reject };
    const tmo = timeoutMs ?? (LONG_COMMAND.test(line) ? 600_000 : (this.options.commandTimeoutMs ?? 10_000));
    if (tmo > 0 && Number.isFinite(tmo)) {
      const arm = () => {
        const armedAt = Date.now();
        p.timer = setTimeout(() => expire(armedAt), tmo);
        (p.timer as { unref?: () => void }).unref?.();
      };
      const expire = (armedAt: number) => {
        // Still answering, and working or held since the timer started: the "ok" is only queued.
        if (Date.now() - this.statusAt < STATUS_FRESH_MS && Math.max(this.busyAt, this.ackAt) >= armedAt) return arm();
        const i = this.pending.indexOf(p);
        if (i >= 0) {
          this.pending.splice(i, 1);
          this.inFlightBytes = Math.max(0, this.inFlightBytes - p.size);
        }
        reject(new ToolError("unavailable", `timeout waiting for "ok" to: ${line}`));
        // Lines waiting for room must not wait for an "ok" that will never come.
        for (const w of this.roomWaiters.splice(0)) w();
      };
      arm();
    }
    this.pending.push(p);
    this.inFlightBytes += size;
    await this.transport.write(line + "\n");
    return { done };
  }

  async sendCommand(line: string): Promise<string[]> {
    const clean = line.trim();
    if (!clean) return [];
    const { done } = await this.enqueueLine(clean);
    return done;
  }

  /** Request a fresh status report. */
  async status(timeoutMs = 2000): Promise<MachineStatus> {
    if (!this.transport.isOpen) return this.lastStatus;
    const p = new Promise<MachineStatus>((resolve, reject) => {
      const t = setTimeout(() => reject(new ToolError("unavailable", "status report timeout")), timeoutMs);
      this.statusWaiters.push((s) => {
        clearTimeout(t);
        resolve(s);
      });
    });
    await this.transport.write("?");
    return p;
  }

  lastKnownStatus(): MachineStatus {
    return this.lastStatus;
  }

  async waitForIdle(opts: { signal?: AbortSignal; timeoutMs?: number; intervalMs?: number } = {}): Promise<MachineStatus> {
    const deadline = Date.now() + (opts.timeoutMs ?? 3_600_000);
    for (;;) {
      if (opts.signal?.aborted) throw new ToolError("cancelled", "aborted");
      const s = await this.status();
      if (s.state === "idle") return s;
      if (s.state === "alarm") throw new ToolError("precondition", `machine in alarm: ${s.alarm ?? s.rawState}`);
      if (Date.now() > deadline) throw new ToolError("unavailable", "timeout waiting for idle");
      await new Promise((r) => setTimeout(r, opts.intervalMs ?? 20));
    }
  }

  // ------------------------------------------------------------------ machine actions

  async home(): Promise<void> {
    await this.sendCommand("$H");
    await this.waitForIdle();
  }

  async unlock(): Promise<void> {
    await this.sendCommand("$X");
    this.alarmCode = null;
  }

  async jog(req: JogRequest): Promise<void> {
    const caps = this.capabilities();
    const st = await this.status();
    const target: Partial<Vec3> = {};
    const words: string[] = [];
    for (const a of ["x", "y", "z"] as const) {
      const v = req[a];
      if (v === undefined) continue;
      target[a] = req.mode === "absolute" ? v : st.mpos[a] + v;
      words.push(`${a.toUpperCase()}${fmt(req.mode === "absolute" ? v : v)}`);
    }
    if (!words.length) throw new ToolError("invalid_args", "jog needs at least one axis");
    assertPointWithinTravel(target, caps.travel);
    const mode = req.mode === "absolute" ? "G53" : "G91";
    await this.sendCommand(`$J=G21 ${mode} ${words.join(" ")} F${fmt(req.feed, 1)}`);
    await this.waitForIdle();
  }

  async setWorkOrigin(axes: Partial<Vec3>): Promise<void> {
    const words = (["x", "y", "z"] as const)
      .filter((a) => axes[a] !== undefined)
      .map((a) => `${a.toUpperCase()}${fmt(axes[a]!)}`);
    if (!words.length) throw new ToolError("invalid_args", "no axes given");
    await this.sendCommand(`G10 L20 P1 ${words.join(" ")}`);
  }

  async toolChange(tool: number): Promise<void> {
    if (this.options.toolChange) return this.options.toolChange(tool, this);
    await this.sendCommand(`M6 T${tool}`);
    await this.waitForIdle();
  }

  async spindle(rpm: number): Promise<void> {
    await this.sendCommand(rpm > 0 ? `M3 S${fmt(rpm, 0)}` : "M5");
  }

  async setOutput(name: OutputName, on: boolean): Promise<void> {
    if (name === "vacuum") await this.sendCommand(on ? "M8" : "M9");
    else if (name === "air") await this.sendCommand(on ? "M7" : "M9");
    else throw new ToolError("unavailable", `Grbl has no "${name}" output (map it to an aux port in grblHAL)`);
  }

  async feedHold(): Promise<void> {
    await this.transport.write("!");
  }

  async resume(): Promise<void> {
    await this.transport.write("~");
  }

  async abort(): Promise<void> {
    await this.transport.write("!");
    await new Promise((r) => setTimeout(r, 30));
    const banner = this.waitBanner(3000).catch(() => "");
    await this.transport.write(new Uint8Array([0x18]));
    await banner;
    this.failAll(new ToolError("cancelled", "aborted"));
  }

  // ------------------------------------------------------------------ streaming jobs

  async runProgram(lines: string[], opts: RunOptions = {}): Promise<JobResult> {
    const started = Date.now();
    const caps = this.capabilities();
    const program = lines.map(cleanLine).filter((l) => l.length > 0);
    const st = await this.status();
    if (st.state === "alarm") throw new ToolError("precondition", `machine in alarm (${st.alarm ?? st.rawState}); home or unlock first`);
    if (!opts.skipLimitCheck) {
      const wco = { x: st.mpos.x - st.wpos.x, y: st.mpos.y - st.wpos.y, z: st.mpos.z - st.wpos.z };
      assertProgramWithinLimits(program, caps.travel, { workOffset: wco, start: st.mpos });
    }
    if (opts.signal?.aborted) throw new ToolError("cancelled", "aborted before start");
    const total = program.length;
    let sent = 0;
    let acked = 0;
    const errors: string[] = [];
    let failure: ToolError | null = null;
    const jobFailed = new Promise<never>((_res, rej) => {
      this.jobAbort = (e) => rej(e);
    });
    jobFailed.catch(() => {});
    const onAbort = () => this.jobAbort?.(new ToolError("cancelled", "job aborted"));
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    const acks: Promise<void>[] = [];
    try {
      for (const line of program) {
        if (opts.signal?.aborted) throw new ToolError("cancelled", "job aborted");
        if (failure) throw failure;
        const ack = await Promise.race([this.enqueueLine(line), jobFailed]);
        sent++;
        acks.push(
          ack.done.then(
            () => {
              acked++;
              opts.onProgress?.({ fraction: acked / total, linesSent: sent, linesTotal: total });
            },
            (e: ToolError) => {
              // Later lines only fail because of the first one.
              if (failure) return;
              failure = e;
              errors.push(e.message);
              this.jobAbort?.(e);
            },
          ),
        );
      }
      await Promise.race([Promise.all(acks), jobFailed]);
      if (failure) throw failure;
      await Promise.race([this.waitForIdle({ timeoutMs: Infinity, ...(opts.signal ? { signal: opts.signal } : {}) }), jobFailed]);
      return { ok: true, linesSent: sent, linesTotal: total, errors: [], cancelled: false, durationMs: Date.now() - started };
    } catch (err) {
      const e = err instanceof ToolError ? err : new ToolError("internal", String(err));
      if (e.code === "cancelled" || opts.signal?.aborted) {
        await this.abort().catch(() => {});
        return { ok: false, linesSent: sent, linesTotal: total, errors: ["cancelled"], cancelled: true, durationMs: Date.now() - started };
      }
      failure ??= e;
      // Stop the machine on any streaming error: hold, then reset (flushes the planner).
      await this.abort().catch(() => {});
      if (!errors.includes(e.message)) errors.push(e.message);
      return { ok: false, linesSent: sent, linesTotal: total, errors, cancelled: false, durationMs: Date.now() - started };
    } finally {
      this.jobAbort = null;
      opts.signal?.removeEventListener("abort", onAbort);
    }
  }
}
