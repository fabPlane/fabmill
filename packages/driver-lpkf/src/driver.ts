/** Provisional ProtoMat driver. The host owns the work origin. */
import {
  BaseDriver,
  ToolError,
  isStopUnconfirmed,
  assertPointWithinTravel,
  assertProgramWithinLimits,
  sleep,
  throwIfAborted,
  type JogRequest,
  type MachineDriver,
  type RunOptions,
  type Transport,
} from "@fab-mill/core";
import { LPKF_MODELS, type LpkfModel } from "@fab-mill/protocol";
import type { Capabilities, JobResult, MachineInfo, MachineStatus, OutputName, Travel, Vec3 } from "@fab-mill/protocol";
import { LpkfPorts, WR, stepsToMm } from "./commands";
import { createSmcu4Dialect, provisionalSmcu2Dialect, provisionalSmcu4Dialect, type Smcu4Dialect, type Smcu4Reply, type Smcu4StatusBits } from "./dialect";
import { smcu4Error, smcu4ErrorText } from "./errors";
import { Smcu4Link } from "./link";
import { SMCU4_MAX_PAYLOAD, joinPayload, packCommands } from "./telegram";
import { GcodeTranslator, type TranslateStep } from "./translate";

export { LPKF_MODELS, type LpkfModel };

export interface LpkfDriverOptions {
  /** Model key from LPKF_MODELS (default "S63"). */
  model?: string;
  /** Override the travel envelope (machine frame: X/Y from 0, Z from -z to 0). */
  travel?: Travel;
  /** Motor steps per mm (default 1000 = 1 µm/step) [I]. */
  stepsPerMm?: number;
  /** Keep-alive period in ms (default 10000; 0 disables). */
  keepAliveMs?: number;
  /** Background status poll period (default 1000; 0 disables). */
  pollIntervalMs?: number;
  /** Ack deadline per telegram (default 2000). */
  ackTimeoutMs?: number;
  /** Longest wait for motion to finish (default 1 h). */
  idleTimeoutMs?: number;
  /** Pulse the reset line on connect (no-op without setSignals). Default false. */
  resetOnConnect?: boolean;
  /** Dialect implementation. Default is numbered SMCU4, or SMCU2 for the S62. */
  dialect?: Smcu4Dialect;
  /** Deadline for the numbered completion after the transport ACK (default idleTimeoutMs). */
  completionTimeoutMs?: number;
  /** Heartbeat loss window in ms after a heartbeat has been seen (default 30000; 0 disables). */
  heartbeatTimeoutMs?: number;
}

/**
 * LPKF support is simulator-only until it is qualified on a real controller (STATUS.md lists the
 * open checks). `allowHardware` does not lift this. Remove this gate to enable hardware.
 */
export function assertLpkfSimulatorOnly(transport: Transport): void {
  if (transport.hardware)
    throw new ToolError("unavailable", "LPKF support is simulator-only: it has not been qualified on a real machine");
}

/** Commands still allowed after a fault: queries, stop, clear and spindle-off. Everything else could
 * move the machine or start the spindle. */
const SAFE_AFTER_FAULT = /^(OS|OI|!ON\d*|!RD[\d,]*|!RV\d*|!KA\d+|!ST|!CB|!RM0|!EM0)$/;

interface RawStatus {
  bits: Smcu4StatusBits;
  mpos: Vec3;
}

export class LpkfDriver extends BaseDriver implements MachineDriver {
  readonly id: string;
  private readonly profile: typeof LPKF_MODELS[LpkfModel];
  readonly dialect: Smcu4Dialect;
  readonly link: Smcu4Link;
  private readonly opts: Required<Omit<LpkfDriverOptions, "travel" | "dialect">> & { travel: Travel | undefined };
  private origin: Vec3 = { x: 0, y: 0, z: 0 };
  private keepAliveTimer: ReturnType<typeof setInterval> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private polling = false;
  private connected = false;
  private spindleRpm = 0;
  private currentTool = 0;
  private lastPosition: Vec3 = { x: 0, y: 0, z: 0 };
  /** Every E<n> seen in any reply, in arrival order. */
  private readonly errorLog: number[] = [];
  /** Machine event or unconfirmed stop. Blocks everything but SAFE_AFTER_FAULT until reconnect. */
  private fault: ToolError | null = null;
  /** Bumped by every stop; a running job ends when it changes. */
  private stopCount = 0;
  /** Alarm bit of the last status word. */
  private alarmActive = false;
  private stopping: Promise<void> | null = null;
  /** Machine actions and jobs in progress. */
  private activeOps = 0;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    readonly transport: Transport,
    options: LpkfDriverOptions = {},
  ) {
    super();
    const model = (options.model ?? options.dialect?.model ?? "S63").toUpperCase() as LpkfModel;
    const profile = LPKF_MODELS[model];
    const dialect = options.dialect ?? (
      profile?.controller === "SMCU2" ? provisionalSmcu2Dialect
        : profile?.rv21DeviceId != null ? createSmcu4Dialect(model)
        : provisionalSmcu4Dialect
    );
    if (!profile || (dialect.model && model !== dialect.model) ||
        (profile.controller === "SMCU2") !== (dialect.mode === "ascii"))
      throw new ToolError("invalid_args", `Incompatible LPKF model and dialect: ${model}, ${dialect.name}`);
    if (options.travel && dialect.mode) {
      const { x, y, z } = options.travel;
      if (x.min < 0 || y.min < 0 || z.max > 0 ||
          x.max > profile.travel.x || y.max > profile.travel.y || z.min < -profile.travel.z)
        throw new ToolError("invalid_args", "Travel override exceeds model envelope");
    }
    this.profile = profile;
    this.id = dialect.mode === "ascii" ? "lpkf-smcu2" : "lpkf";
    // Both direct actions and dry-run G-code translation use these checks.
    this.dialect = dialect.mode ? dialect : {
      ...dialect,
      spindle(rpm) {
        if (!Number.isFinite(rpm) || rpm < 0 || rpm > profile.maxRpm)
          throw new ToolError("invalid_args", `RPM outside 0..${profile.maxRpm}`);
        return dialect.spindle(rpm);
      },
      toolChange(tool) {
        if (!Number.isInteger(tool) || tool < 1 || tool > profile.slots)
          throw new ToolError("invalid_args", `Expected tool slot 1..${profile.slots}`);
        return dialect.toolChange(tool);
      },
    };
    this.opts = {
      model,
      travel: options.travel,
      stepsPerMm: options.stepsPerMm ?? 1000,
      keepAliveMs: options.keepAliveMs ?? 10_000,
      pollIntervalMs: options.pollIntervalMs ?? 1000,
      ackTimeoutMs: options.ackTimeoutMs ?? 2000,
      idleTimeoutMs: options.idleTimeoutMs ?? 3_600_000,
      resetOnConnect: options.resetOnConnect ?? false,
      completionTimeoutMs: options.completionTimeoutMs ?? (options.idleTimeoutMs ?? 3_600_000),
      heartbeatTimeoutMs: options.heartbeatTimeoutMs ?? 30_000,
    };
    this.link = new Smcu4Link(transport, this.dialect, this.opts.ackTimeoutMs, this.opts.completionTimeoutMs);
    this.link.onUnsolicited((frame) => {
      if (frame.flags === 0x80 && /^E-?\d+;$/.test(frame.payload)) {
        this.latch(this.eventError(frame.payload));
        this.emit({ type: "alarm", code: frame.payload.slice(0, -1), message: "LPKF event " + frame.payload });
        if (this.connected) void this.stopMachine(this.eventError(frame.payload)).catch(() => undefined);
      }
    });
  }

  /** Host-side work origin (machine coordinates of work zero). */
  get workOrigin(): Vec3 {
    return { ...this.origin };
  }

  // ---------------------------------------------------------------------------------------
  // Connection
  // ---------------------------------------------------------------------------------------

  async connect(opts: { signal?: AbortSignal } = {}): Promise<MachineInfo> {
    assertLpkfSimulatorOnly(this.transport);
    if (!this.transport.isOpen) await this.transport.open();
    this.link.start();
    this.fault = null; // an event during the handshake below latches again
    try {
      if (this.opts.resetOnConnect) await this.dialect.resetPulse(this.transport);
      throwIfAborted(opts.signal);
      await this.link.synchronize();
      const replies = await this.exec(this.dialect.handshake());
      if (this.dialect.mode === "numbered") {
        const [status, id] = replies;
        if (status?.kind !== "status") throw new ToolError("precondition", "Invalid OS handshake reply");
        if (id?.kind !== "other" || id.text !== String(this.profile.rv21DeviceId))
          throw new ToolError("precondition", `LPKF RV21 device ID mismatch, expected ${this.profile.rv21DeviceId}`);
        const shared = Object.entries(LPKF_MODELS).filter(([, row]) => row.rv21DeviceId === this.profile.rv21DeviceId).map(([name]) => name);
        if (shared.length > 1) {
          this.emit({ type: "message", level: "warn", text: "LPKF device ID " + this.profile.rv21DeviceId + " is shared by " + shared.join(", ") + "; using the selected " + this.opts.model + " envelope" });
        }
      }
      this.connected = true;
      this.machineInfo = {
        driver: this.id,
        model: `LPKF ProtoMat ${this.opts.model}`,
        protocol: this.profile.protocol,
        capabilities: this.buildCapabilities(),
      };
      await this.status();
      this.startTimers();
      return this.machineInfo;
    } catch (err) {
      this.teardown();
      throw err;
    }
  }

  async disconnect(): Promise<void> {
    this.stopTimers();
    if (this.connected && this.transport.isOpen) {
      const reason = new ToolError("unavailable", "LPKF: disconnected");
      if (this.stopping || this.activeOps > 0) await this.stopMachine(reason).catch(() => undefined);
      else this.link.interrupt(reason); // never wait for a pending status poll
      await this.link.closeSession().catch(() => undefined);
    }
    this.teardown();
    if (this.transport.isOpen) await this.transport.close();
  }

  private teardown(): void {
    this.stopTimers();
    this.connected = false;
    this.link.stop();
  }

  private buildCapabilities(): Capabilities {
    const m = this.profile;
    const travel: Travel = this.opts.travel ?? {
      x: { min: 0, max: m.travel.x },
      y: { min: 0, max: m.travel.y },
      z: { min: -m.travel.z, max: 0 },
    };
    const spm = this.opts.stepsPerMm;
    return {
      axes: ["x", "y", "z"],
      travel,
      stepsPerMm: { x: spm, y: spm, z: spm },
      hasAtc: m.slots > 0,
      toolSlots: m.slots,
      hasSurfaceProbe: false,
      hasToolSetter: false,
      hasAutolevel: false,
      hasCamera: m.camera === true,
      hasVacuum: true,
      hasAirBlast: false,
      hasLight: false,
      spindle: { minRpm: 0, maxRpm: m.maxRpm },
      maxFeedMmMin: m.maxFeed,
      flags: [m.protocol, "provisional-dialect", "host-side-work-origin"],
    };
  }

  private startTimers(): void {
    this.stopTimers();
    const unref = (t: unknown) => (t as { unref?: () => void }).unref?.();
    if (!this.dialect.mode && this.opts.keepAliveMs > 0) {
      this.keepAliveTimer = setInterval(() => {
        if (!this.connected) return;
        this.exec([this.dialect.keepAlive()]).catch((e: unknown) =>
          this.emit({ type: "message", level: "warn", text: `keep-alive failed: ${(e as Error).message}` }),
        );
      }, this.opts.keepAliveMs);
      unref(this.keepAliveTimer);
    }
    if (this.dialect.mode === "numbered" && this.opts.heartbeatTimeoutMs > 0) {
      // A pending command can block a job for as long as its move takes, so check on a timer too.
      this.heartbeatTimer = setInterval(() => {
        if (this.activeOps > 0 && !this.stopping && this.heartbeatLost())
          void this.stopMachine(new ToolError("unavailable", "LPKF: heartbeat lost")).catch(() => undefined);
      }, Math.max(10, Math.min(1000, this.opts.heartbeatTimeoutMs / 4)));
      unref(this.heartbeatTimer);
    }
    if (this.opts.pollIntervalMs > 0) {
      this.pollTimer = setInterval(() => {
        if (!this.connected || this.polling) return;
        this.polling = true;
        this.status()
          .catch(() => undefined)
          .finally(() => (this.polling = false));
      }, this.opts.pollIntervalMs);
      unref(this.pollTimer);
    }
  }

  /** Stop keep-alive and status poll timers (also done by disconnect()). */
  stopTimers(): void {
    if (this.keepAliveTimer) clearInterval(this.keepAliveTimer);
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.keepAliveTimer = null;
    this.pollTimer = null;
    this.heartbeatTimer = null;
  }

  private assertConnected(): void {
    if (!this.connected) throw new ToolError("precondition", "lpkf: not connected");
  }

  // ---------------------------------------------------------------------------------------
  // Telegram exchange
  // ---------------------------------------------------------------------------------------

  /** Only legacy SMCU4 supports batching commands into one payload. */
  private payloads(commands: string[]): string[] {
    return this.dialect.mode ? commands.map((c) => joinPayload([c])) : packCommands(commands, SMCU4_MAX_PAYLOAD);
  }

  private async send(commands: string[]): Promise<Smcu4Reply[]> {
    const gated = commands.some((c) => !SAFE_AFTER_FAULT.test(c.replace(/[\s;]/g, "")));
    // Do not queue behind a stop whose outcome is unknown: wait, then check for a fault.
    if (gated && this.stopping) await this.stopping.catch(() => undefined);
    const tokens: Smcu4Reply[] = [];
    const stops = this.stopCount;
    for (const payload of this.payloads(commands)) {
      if (this.stopCount !== stops) throw new ToolError("cancelled", "LPKF: stopped");
      if (gated && this.connected) this.assertNoMachineFault();
      const r = await this.link.request(payload);
      for (const t of r.tokens) {
        if (t.kind === "error") this.recordError(t.code);
        tokens.push(t);
        if (t.kind === "error") return tokens;
      }
    }
    return tokens;
  }

  /** Like send(), but throws the first E<n> in the replies. */
  private async exec(commands: string[]): Promise<Smcu4Reply[]> {
    const tokens = await this.send(commands);
    const e = tokens.find((t) => t.kind === "error");
    if (e && e.kind === "error") throw smcu4Error(e.code, commands.join(";").slice(0, 80));
    return tokens;
  }

  private eventError(event: string): ToolError {
    return new ToolError("precondition", `LPKF: stopped on machine event ${event} Reconnect to clear it.`);
  }

  /** An unconfirmed stop is the worse fault, so an event never replaces it. */
  private latch(fault: ToolError): void {
    if (!isStopUnconfirmed(this.fault)) this.fault = fault;
  }

  private heartbeatLost(): boolean {
    const last = this.link.lastHeartbeatAt;
    return this.dialect.mode === "numbered" && this.opts.heartbeatTimeoutMs > 0 && last !== null &&
      Date.now() - last > this.opts.heartbeatTimeoutMs;
  }

  private assertNoMachineFault(): void {
    if (this.fault) throw this.fault;
    if (this.heartbeatLost()) throw new ToolError("unavailable", "LPKF: heartbeat lost");
  }

  /**
   * Stop motion, clear the controller's buffer and turn the spindle off, ahead of everything
   * else. The pending request and all queued ones fail with `reason`, so no motion command can
   * follow the stop. Concurrent calls share one stop sequence. With `keepAlarm` the buffer is
   * not cleared, because that command also clears an alarm, which is the operator's to do.
   */
  private stopMachine(reason: ToolError, keepAlarm = false): Promise<void> {
    this.stopping ??= this.sendStop(reason, keepAlarm).finally(() => (this.stopping = null));
    return this.stopping;
  }

  private async sendStop(reason: ToolError, keepAlarm: boolean): Promise<void> {
    this.stopCount++;
    const commands = [...(keepAlarm ? this.dialect.feedHold() : this.dialect.abort()), ...this.dialect.spindle(0)];
    try {
      const replies = await this.link.preempt(this.payloads(commands), reason);
      const errors = replies.flatMap((r) => r.tokens).filter((t) => t.kind === "error");
      for (const e of errors) this.recordError(e.code);
      // Alarm codes (100 and up) report that motion was cut short; lower ones refuse the command.
      const refused = errors.find((e) => e.code < 100);
      if (refused) throw smcu4Error(refused.code, "stop refused");
      this.spindleRpm = 0;
    } catch (e) {
      const fault = new ToolError(
        "unavailable",
        `LPKF: stop not confirmed, the machine may still be moving with the spindle on. ` +
          `Make it safe at the machine, then reconnect. (${(e as Error).message})`,
        { stopUnconfirmed: true },
      );
      this.latch(fault);
      this.emit({ type: "alarm", code: "STOP_UNCONFIRMED", message: fault.message });
      throw fault;
    }
  }

  /** Track an action that may move the machine, so disconnect() knows to stop it. */
  private async operation<T>(fn: () => Promise<T>, reportsStop = false): Promise<T> {
    const stops = this.stopCount;
    this.activeOps++;
    try {
      const result = await fn();
      // An action cut short by a stop must not look finished.
      if (this.stopCount !== stops && !reportsStop) throw new ToolError("cancelled", "LPKF: stopped");
      return result;
    } catch (err) {
      if (this.stopCount !== stops) {
        await this.stopping?.catch(() => undefined);
        if (isStopUnconfirmed(this.fault)) throw this.fault;
      }
      throw err;
    } finally {
      this.activeOps--;
    }
  }

  private recordError(code: number): void {
    this.errorLog.push(code);
    if (code >= 100) this.emit({ type: "alarm", code: `E${code}`, message: smcu4ErrorText(code) });
    else this.emit({ type: "message", level: "error", text: `LPKF E${code}: ${smcu4ErrorText(code)}` });
  }

  // ---------------------------------------------------------------------------------------
  // Status
  // ---------------------------------------------------------------------------------------

  private async rawStatus(): Promise<RawStatus> {
    const tokens = await this.exec(this.dialect.statusQuery());
    if (this.dialect.mode && (!tokens.some(t => t.kind === "status") ||
        ![0, 1, 2].every(axis => tokens.some(t => t.kind === "position" && t.axis === axis))))
      throw new ToolError("unavailable", "Incomplete LPKF status");
    let word = 0;
    const mpos: Vec3 = { x: 0, y: 0, z: 0 };
    const scale = { stepsPerMm: this.opts.stepsPerMm };
    for (const t of tokens) {
      if (t.kind === "status") word = t.word;
      else if (t.kind === "position") {
        const v = stepsToMm(t.steps, scale);
        const axis = t.axis + (this.dialect.mode ? 1 : 0);
        if (axis === 1) mpos.x = v;
        else if (axis === 2) mpos.y = v;
        else if (axis === 3) mpos.z = this.dialect.mode ? -v : v;
      }
    }
    this.lastPosition = { ...mpos };
    const bits = this.dialect.parseStatusWord(word);
    this.alarmActive = bits.alarm;
    return { bits, mpos };
  }

  async status(): Promise<MachineStatus> {
    if (!this.transport.isOpen) {
      return { state: "disconnected", mpos: { x: 0, y: 0, z: 0 }, wpos: { x: 0, y: 0, z: 0 }, feed: 0, spindleRpm: 0 };
    }
    const { bits, mpos } = await this.rawStatus();
    const o = this.origin;
    const status: MachineStatus = {
      state: bits.alarm || this.fault ? "alarm" : bits.busy ? "run" : "idle",
      rawState: `OS${bits.raw}`,
      mpos,
      wpos: { x: mpos.x - o.x, y: mpos.y - o.y, z: mpos.z - o.z },
      feed: 0,
      spindleRpm: bits.spindle ? this.spindleRpm : 0,
      tool: this.currentTool,
      outputs: { vacuum: bits.vacuum },
      ...(this.fault ? { alarm: this.fault.message }
        : bits.alarm ? { alarm: "controller reports an error/alarm state [U]" } : {}),
    };
    this.emit({ type: "status", status });
    return status;
  }

  /** Poll the status word until the machine is not busy (fails on the alarm bit). */
  async waitForIdle(signal?: AbortSignal): Promise<Vec3> {
    const deadline = Date.now() + this.opts.idleTimeoutMs;
    for (;;) {
      throwIfAborted(signal);
      const s = await this.rawStatus();
      if (s.bits.alarm) throw new ToolError("precondition", "LPKF: machine reports alarm");
      if (!s.bits.busy) return s.mpos;
      if (Date.now() > deadline) throw new ToolError("unavailable", "LPKF: timed out waiting for motion to finish");
      await sleep(20, signal);
    }
  }

  // ---------------------------------------------------------------------------------------
  // Machine actions
  // ---------------------------------------------------------------------------------------

  /** Raw SMCU4 payload (commands separated by ";"); returns the reply tokens as text. */
  async sendCommand(line: string): Promise<string[]> {
    this.assertConnected();
    if (this.dialect.mode && /[\r\n]/.test(line)) throw new ToolError("invalid_args", "Expected a single command line");
    const cmds = line.split(";").map((c) => c.trim()).filter(Boolean);
    const tokens = await this.operation(() => this.exec(cmds));
    return tokens.map((t) => {
      switch (t.kind) {
        case "status":
          return `OS${t.word}`;
        case "position":
          return `ON${t.axis},${t.steps}`;
        case "port":
          return `RD${t.port},${t.value}`;
        case "error":
          return `E${t.code}`;
        case "other":
          return t.text;
      }
    });
  }

  async home(): Promise<void> {
    this.assertConnected();
    await this.operation(async () => {
      await this.exec(this.dialect.home());
      await this.waitForIdle();
    });
  }

  async unlock(): Promise<void> {
    this.assertConnected();
    await this.exec(this.dialect.unlock());
  }

  async jog(req: JogRequest): Promise<void> {
    this.assertConnected();
    if (!(req.feed > 0)) throw new ToolError("invalid_args", "jog feed must be > 0");
    const axes = (["x", "y", "z"] as const).filter((a) => req[a] !== undefined);
    if (axes.length === 0) return;
    const { mpos } = await this.rawStatus();
    const target = { ...mpos };
    for (const a of axes) target[a] = req.mode === "absolute" ? req[a]! : mpos[a] + req[a]!;
    assertPointWithinTravel(target, this.capabilities().travel);
    const tr = this.translator(mpos);
    const steps = [...tr.prelude(), ...tr.translate(`G53 G1 X${target.x} Y${target.y} Z${target.z} F${req.feed}`)];
    await this.operation(async () => {
      await this.exec(cmdsOf(steps));
      await this.waitForIdle();
    });
  }

  async setWorkOrigin(axes: Partial<Vec3>): Promise<void> {
    this.assertConnected();
    const { mpos } = await this.rawStatus();
    for (const a of ["x", "y", "z"] as const) {
      const v = axes[a];
      if (v !== undefined) this.origin[a] = mpos[a] - v;
    }
  }

  async toolChange(tool: number): Promise<void> {
    this.assertConnected();
    if (!Number.isInteger(tool)) throw new ToolError("invalid_args", "tool must be an integer");
    await this.operation(async () => {
      await this.exec(this.dialect.toolChange(tool));
      await this.waitForIdle();
    });
    this.currentTool = tool;
  }

  async spindle(rpm: number): Promise<void> {
    this.assertConnected();
    if (rpm < 0 || !Number.isFinite(rpm)) throw new ToolError("invalid_args", "rpm must be >= 0");
    await this.exec(this.dialect.spindle(rpm));
    this.spindleRpm = rpm;
  }

  async setOutput(name: OutputName, on: boolean): Promise<void> {
    this.assertConnected();
    if (name !== "vacuum") throw new ToolError("unavailable", `LPKF has no "${name}" output`);
    await this.exec([this.dialect.vacuum?.(on) ?? WR(LpkfPorts.VACUUM, on ? 1 : 0)]);
  }

  async feedHold(): Promise<void> {
    await this.exec(this.dialect.feedHold());
  }

  async resume(): Promise<void> {
    await this.exec(this.dialect.resume());
  }

  async abort(): Promise<void> {
    await this.stopMachine(new ToolError("cancelled", "LPKF: stopped"));
  }

  // ---------------------------------------------------------------------------------------
  // Programs
  // ---------------------------------------------------------------------------------------

  private translator(pos: Vec3, skipLimitCheck = false): GcodeTranslator {
    return new GcodeTranslator({
      dialect: this.dialect,
      ...(!skipLimitCheck ? { travel: this.capabilities().travel } : {}),
      stepsPerMm: this.opts.stepsPerMm,
      origin: this.origin,
      pos,
      tool: this.currentTool,
      spindleRpm: this.spindleRpm,
    });
  }

  runProgram(lines: string[], opts: RunOptions = {}): Promise<JobResult> {
    return this.operation(() => this.streamProgram(lines, opts), true);
  }

  private async streamProgram(lines: string[], opts: RunOptions): Promise<JobResult> {
    this.assertConnected();
    this.assertNoMachineFault();
    const started = Date.now();
    // Pre-flight 1: every line must translate (unsupported codes fail before anything is sent).
    const dry = this.translator(this.lastPosition, opts.skipLimitCheck);
    lines.forEach((l) => dry.translate(l));
    // Pre-flight 2: soft limits with the host-side origin as the work offset.
    if (!opts.skipLimitCheck) assertProgramWithinLimits(lines, this.capabilities().travel, { workOffset: this.origin });
    throwIfAborted(opts.signal);

    const total = lines.length;
    const signal = opts.signal;
    const errors: string[] = [];
    const errBase = this.errorLog.length;
    let sent = 0;
    let cancelled = false;
    const stopsBefore = this.stopCount;
    const onAbort = () => void this.stopMachine(new ToolError("cancelled", "job aborted")).catch(() => undefined);
    signal?.addEventListener("abort", onAbort, { once: true });
    const progress = () => {
      const fraction = total === 0 ? 1 : sent / total;
      opts.onProgress?.({ fraction, linesSent: sent, linesTotal: total });
      if (opts.jobId) this.emit({ type: "progress", jobId: opts.jobId, fraction });
    };
    const checkErrors = () => {
      this.assertNoMachineFault();
      const fresh = this.errorLog.slice(errBase);
      if (fresh.length) throw smcu4Error(fresh[0]!, "during job");
      throwIfAborted(signal);
      if (this.stopCount !== stopsBefore) throw new ToolError("cancelled", "LPKF: stopped");
    };

    let lastTranslator: GcodeTranslator | null = null;
    try {
      const { mpos } = await this.rawStatus();
      const tr = this.translator(mpos, opts.skipLimitCheck);
      lastTranslator = tr;
      let batch: string[] = cmdsOf(tr.prelude());
      let batchLen = joinPayload(batch).length;
      let linesInBatch = 0;
      const flush = async () => {
        checkErrors();
        if (batch.length) await this.send(batch);
        batch = [];
        batchLen = 0;
        sent += linesInBatch;
        linesInBatch = 0;
        checkErrors();
        progress();
      };
      for (const line of lines) {
        throwIfAborted(signal);
        checkErrors();
        for (const step of tr.translate(line)) {
          if (step.kind === "cmd") {
            const len = step.command.length + 1;
            if (batchLen + len > SMCU4_MAX_PAYLOAD) await flush();
            batch.push(step.command);
            batchLen += len;
          } else if (step.kind === "sync") {
            await flush();
            tr.resync(await this.waitForIdle(signal));
          } else if (step.kind === "dwell") {
            await sleep(step.ms, signal);
          } else {
            this.emit({ type: "message", level: "warn", text: step.text });
          }
        }
        linesInBatch++;
        this.currentTool = tr.machine.tool;
        this.spindleRpm = tr.machine.spindleRpm;
      }
      await flush();
      await this.waitForIdle(signal);
      checkErrors();
    } catch (err) {
      if (err instanceof ToolError && err.code === "cancelled") cancelled = true;
      else errors.push(err instanceof Error ? err.message : String(err));
    } finally {
      signal?.removeEventListener("abort", onAbort);
      // G10 inside the program updates the host-side origin (even if the job stopped early).
      if (lastTranslator) Object.assign(this.origin, lastTranslator.origin);
    }
    // Report only once the stop has gone out. A failure that sent no stop itself (a refused
    // command, an alarm, no reply) still needs one, or the spindle would be left running.
    if (this.stopCount !== stopsBefore) {
      await this.stopping?.catch(() => undefined);
    } else if (cancelled || errors.length > 0) {
      const alarm = this.alarmActive || this.errorLog.slice(errBase).some((code) => code >= 100);
      await this.stopMachine(new ToolError("cancelled", "LPKF: stopped"), !cancelled && alarm).catch(() => undefined);
    }
    // A cancellation the machine did not confirm is a failure, not a cancellation.
    const stopUnconfirmed = isStopUnconfirmed(this.fault);
    if (stopUnconfirmed) {
      cancelled = false;
      errors.push(this.fault!.message);
    } else if (this.stopCount !== stopsBefore) this.spindleRpm = 0;
    return { ok: errors.length === 0 && !cancelled, linesSent: sent, linesTotal: total, errors, cancelled, ...(stopUnconfirmed ? { stopUnconfirmed } : {}), durationMs: Date.now() - started };
  }
}

function cmdsOf(steps: TranslateStep[]): string[] {
  return steps.flatMap((s) => (s.kind === "cmd" ? [s.command] : []));
}
