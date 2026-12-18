/**
 * VirtualMachine: a clean-room, stateful desktop PCB mill. It interprets G-code lines (Grbl /
 * grblHAL / Smoothie-Carvera flavoured), plans them into motion blocks and executes them on a
 * fixed simulation tick. Protocol front-ends (text, grbl, makera, lpkf) feed it lines and
 * real-time commands; it never touches I/O itself.
 *
 * Coordinates: "logical" machine coordinates are what the planner commands (MPos without bed
 * compensation). The actual spindle position adds the autolevel height map in Z. MPos.z is the
 * tip of a reference-length tool; a real tool's tip sits `lengthOffset` lower.
 *
 * Every line is executed by a generator: it yields while it waits (planner full, motion still
 * running, spindle spinning up), so sync commands (probe, M6, $H, G32) block later lines exactly
 * like on real firmware and the "ok" for a line is only produced when the generator finishes.
 */
import type { Vec3 } from "@fab-mill/protocol";
import { parseGcodeLine, type ParsedLine } from "@fab-mill/core";
import { ALARMS, AlarmRaised, GcodeError, type AlarmInfo } from "./errors";
import { HeightMap, type HeightMapData } from "./heightmap";
import {
  lerp,
  makeMove,
  replan,
  stepMove,
  type AxisLimits,
  type Block,
  type MoveBlock,
  type ProbeSpec,
  type TimeCategory,
} from "./motion";
import type { Preset, SimTool } from "./presets";
import { TraceRecorder } from "./trace";
import { World } from "./world";

export type LineResult = { ok: true } | { ok: false; code: number; message: string };
export type LineCallback = (r: LineResult) => void;

export interface MachineListener {
  /** Feedback text ("[MSG:...]" style content without brackets). */
  message?(text: string): void;
  alarm?(alarm: AlarmInfo): void;
  probe?(pos: Vec3, hit: boolean): void;
  reset?(): void;
}

export interface MachineOptions {
  /** Simulation tick in ms (default 2). */
  tickMs?: number;
  /** Operator presses "resume" automatically after M0/M1/manual tool change (run mode). */
  autoResume?: boolean;
  recorder?: TraceRecorder;
}

type GenStep = Generator<void, void, void>;
type Axis = "x" | "y" | "z";
const AXES: Axis[] = ["x", "y", "z"];

const zero = (): Vec3 => ({ x: 0, y: 0, z: 0 });

const KNOWN_G = new Set([
  0, 1, 2, 3, 4, 10, 17, 18, 19, 20, 21, 28, 28.1, 28.2, 30, 30.1, 32, 38.2, 38.3, 38.4, 38.5, 38.6,
  40, 43, 43.1, 49, 53, 54, 55, 56, 57, 58, 59, 80, 90, 90.1, 91, 91.1, 92, 92.1, 93, 94,
]);

export interface MachineSnapshot {
  state: string;
  mpos: Vec3;
  wpos: Vec3;
  wco: Vec3;
  feedRate: number;
  feedCommanded: number;
  spindleRpm: number;
  spindleTarget: number;
  spindleDir: 0 | 3 | 4;
  tool: number;
  tlo: number;
  overrides: { feed: number; rapid: number; spindle: number };
  outputs: { vacuum: boolean; air: boolean; light: boolean; flood: boolean; mist: boolean; extOut: boolean };
  alarm: AlarmInfo | null;
  homed: boolean;
  compensation: boolean;
  plannerFree: number;
  probe: { pos: Vec3; hit: boolean } | null;
  wcsIndex: number;
  units: "mm" | "inch";
  absolute: boolean;
  colletClamped: boolean;
  atcState: number;
}

export class VirtualMachine {
  readonly world: World;
  readonly recorder: TraceRecorder;
  readonly tickMs: number;
  autoResume: boolean;
  clockMs = 0;

  // ---- live machine state ----
  pos: Vec3;
  private plan: Vec3;
  private velocity = 0;
  private holdRequested = false;
  private paused = false; // M0 / manual tool change wait
  alarm: AlarmInfo | null = null;
  homed = false;
  private homing = false;
  private jogging = false;
  private atcState = 0;

  // ---- modal state (parser) ----
  private motionMode = 0;
  private inch = false;
  private absolute = true;
  private arcAbsolute = false;
  private plane: 17 | 18 | 19 = 17;
  private wcsIndex = 0;
  private feed = 0;
  private spindleS = 0;
  private selectedTool = 0;
  readonly wcs: Vec3[] = Array.from({ length: 6 }, zero);
  private g92 = zero();
  private g28 = zero();
  private g30 = zero();
  tlo = 0;
  readonly toolTable = new Map<number, number>();
  currentTool = 0;
  private colletClamped = true;

  // ---- spindle / outputs ----
  spindleDir: 0 | 3 | 4 = 0;
  spindleTarget = 0;
  spindleRpm = 0;
  private plannedRpm = 0;
  readonly outputs = { vacuum: false, air: false, light: false, flood: false, mist: false, extOut: false };
  readonly overrides = { feed: 100, rapid: 100, spindle: 100 };

  // ---- autolevel ----
  comp: HeightMap | null = null;
  private savedMap: HeightMapData | null = null;
  probeResult: { pos: Vec3; hit: boolean } | null = null;

  // ---- queues ----
  private queue: Block[] = [];
  private current: Block | null = null;
  private currentStartActual: Vec3 | null = null;
  private currentStartMs: number | null = null;
  private tickDt = 0;
  private tickRem = 0;
  private lines: Array<{ text: string; cb?: LineCallback; fn?: () => void }> = [];
  private active: { gen: GenStep; cb?: LineCallback; text: string } | null = null;
  private listeners = new Set<MachineListener>();
  private readonly limits: AxisLimits;
  private readonly tools = new Map<number, SimTool>();

  constructor(
    readonly preset: Preset,
    opts: MachineOptions = {},
  ) {
    this.world = new World(preset);
    this.recorder = opts.recorder ?? new TraceRecorder();
    this.tickMs = opts.tickMs ?? 2;
    this.autoResume = opts.autoResume ?? false;
    this.pos = { ...preset.home };
    this.plan = { ...preset.home };
    this.g28 = { ...preset.home };
    this.g30 = { ...preset.home };
    this.limits = { maxRate: preset.maxRate, accel: preset.accel, junctionDeviation: preset.junctionDeviation };
    for (const t of preset.tools) {
      this.tools.set(t.number, t);
      this.recorder.tools.set(t.number, { number: t.number, diameter: t.diameter, kind: t.kind, name: t.name });
    }
  }

  on(listener: MachineListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emitMessage(text: string): void {
    for (const l of this.listeners) l.message?.(text);
  }

  // =====================================================================================
  // Public API used by protocol front-ends
  // =====================================================================================

  /** Queue a line for execution. cb fires when the line has been fully accepted/executed. */
  submit(text: string, cb?: LineCallback): void {
    this.lines.push(cb ? { text, cb } : { text });
    this.pumpInterpreter();
  }

  /**
   * Queue a non-G-code action (a console/query command) so it runs in line order: it executes
   * once every earlier line has been accepted, like a firmware's serial parser would.
   */
  submitFn(fn: () => void): void {
    this.lines.push({ text: "", fn });
    this.pumpInterpreter();
  }

  /** Lines received but not yet acknowledged (including the one executing). */
  pendingLines(): number {
    return this.lines.length + (this.active ? 1 : 0);
  }

  feedHold(): void {
    if (this.current || this.queue.length || this.active) this.holdRequested = true;
  }

  cycleStart(): void {
    this.holdRequested = false;
    if (this.paused) {
      this.paused = false;
      this.pumpInterpreter();
    }
  }

  jogCancel(): void {
    if (!this.jogging) return;
    this.queue = this.queue.filter((b) => !(b.kind === "move" && b.category === "jog"));
    if (this.current?.kind === "move" && this.current.category === "jog") {
      this.finishMove(this.current, true);
      this.current = null;
    }
    this.velocity = 0;
    this.plan = { ...this.pos };
    this.jogging = false;
  }

  /** Ctrl-X: flush everything; alarm if motion was interrupted (position may be lost). */
  softReset(): void {
    const wasMoving = this.current?.kind === "move" || this.queue.some((b) => b.kind === "move");
    if (this.current?.kind === "move") this.finishMove(this.current, true);
    this.queue = [];
    this.current = null;
    this.lines = [];
    this.active = null;
    this.velocity = 0;
    this.holdRequested = false;
    this.paused = false;
    this.homing = false;
    this.jogging = false;
    this.atcState = 0;
    this.spindleTarget = 0;
    this.spindleDir = 0;
    this.plannedRpm = 0;
    this.outputs.flood = this.outputs.mist = false;
    this.plan = { ...this.pos };
    this.resetModal();
    for (const l of this.listeners) l.reset?.();
    if (wasMoving && !this.alarm) this.raiseAlarm(ALARMS.abortCycle, false);
  }

  /** M112: immediate stop + alarm. */
  emergencyStop(): void {
    this.softReset();
    this.raiseAlarm(ALARMS.estop, false);
  }

  clearAlarm(): void {
    this.alarm = null;
  }

  busy(): boolean {
    return (
      this.current !== null ||
      this.queue.length > 0 ||
      (this.active !== null && !this.paused) ||
      (this.lines.length > 0 && !this.paused) ||
      Math.abs(this.spindleRpm - this.spindleTarget) > 0.5
    );
  }

  /** Advance simulated time by ms (processed in fixed ticks). */
  advance(ms: number): void {
    let left = ms;
    while (left > 1e-9) {
      const dt = Math.min(this.tickMs, left);
      this.tick(dt / 1000);
      left -= dt;
    }
  }

  /** Run until nothing is left to do (or the virtual time budget runs out). */
  runUntilIdle(maxVirtualMs = 24 * 3600 * 1000): void {
    const start = this.clockMs;
    this.pumpInterpreter();
    while (this.busy() && this.clockMs - start < maxVirtualMs) {
      if (this.paused && !this.current && this.queue.length === 0) break;
      if (this.holdRequested && this.velocity === 0 && !this.active) break;
      this.tick(this.tickMs / 1000);
    }
  }

  stateName(): string {
    if (this.alarm) return "Alarm";
    if (this.homing) return "Home";
    if (this.atcState > 0 && this.atcState !== 6 && !this.holdRequested) return "Tool";
    if (this.holdRequested) return this.velocity > 1e-6 ? "Hold:1" : "Hold:0";
    if (this.paused) return "Hold:0";
    if (this.jogging && (this.current || this.queue.length)) return "Jog";
    if (this.current || this.queue.length || this.active) return "Run";
    return "Idle";
  }

  wco(): Vec3 {
    const w = this.wcs[this.wcsIndex]!;
    return { x: w.x + this.g92.x, y: w.y + this.g92.y, z: w.z + this.g92.z + this.tlo };
  }

  /** Actual spindle position (logical + bed compensation). */
  actual(p: Vec3 = this.pos): Vec3 {
    return this.comp ? { x: p.x, y: p.y, z: p.z + this.comp.at(p.x, p.y) } : { ...p };
  }

  snapshot(): MachineSnapshot {
    const mpos = this.actual();
    const wco = this.wco();
    return {
      state: this.stateName(),
      mpos,
      wpos: { x: mpos.x - wco.x, y: mpos.y - wco.y, z: mpos.z - wco.z },
      wco,
      feedRate: this.velocity * 60,
      feedCommanded: this.feed,
      spindleRpm: this.spindleRpm,
      spindleTarget: this.spindleTarget,
      spindleDir: this.spindleDir,
      tool: this.currentTool,
      tlo: this.tlo,
      overrides: { ...this.overrides },
      outputs: { ...this.outputs },
      alarm: this.alarm,
      homed: this.homed,
      compensation: this.comp !== null,
      plannerFree: this.preset.plannerBlocks - this.queue.length,
      probe: this.probeResult,
      wcsIndex: this.wcsIndex,
      units: this.inch ? "inch" : "mm",
      absolute: this.absolute,
      colletClamped: this.colletClamped,
      atcState: this.atcState,
    };
  }

  /** Grbl "$G" style parser state words. */
  parserState(): string {
    const words = [
      `G${this.motionMode}`,
      `G${54 + this.wcsIndex}`,
      `G${this.plane}`,
      this.inch ? "G20" : "G21",
      this.absolute ? "G90" : "G91",
      "G94",
      this.tlo !== 0 ? "G43.1" : "G49",
      this.spindleDir ? `M${this.spindleDir}` : "M5",
      this.outputs.flood ? "M8" : this.outputs.mist ? "M7" : "M9",
      `T${this.currentTool}`,
      `F${this.feed}`,
      `S${this.spindleS}`,
    ];
    return words.join(" ");
  }

  toolTip(p: Vec3 = this.actual()): number {
    const t = this.tools.get(this.currentTool);
    return p.z - (this.currentTool > 0 && t ? t.lengthOffset : -5);
  }

  /** Tool metadata from the rack or from CAM header comments. */
  toolInfo(n: number): SimTool | undefined {
    return this.tools.get(n);
  }

  // =====================================================================================
  // Interpreter
  // =====================================================================================

  private pumpInterpreter(): void {
    for (let guard = 0; guard < 100000; guard++) {
      if (!this.active) {
        if (this.paused) return;
        const next = this.lines.shift();
        if (!next) return;
        if (next.fn) {
          next.fn();
          continue;
        }
        this.recorder.linesProcessed++;
        this.active = { gen: this.execLine(next.text), text: next.text, ...(next.cb ? { cb: next.cb } : {}) };
      }
      const act = this.active;
      let done: boolean;
      try {
        done = act.gen.next().done === true;
      } catch (err) {
        this.active = null;
        const r = this.errorResult(err, act.text);
        act.cb?.(r);
        continue;
      }
      if (!done) return;
      this.active = null;
      act.cb?.({ ok: true });
    }
  }

  private errorResult(err: unknown, line: string): LineResult {
    if (err instanceof GcodeError) {
      this.recorder.events.push({ atMs: this.clockMs, kind: "error", code: err.code, text: err.message, line });
      return { ok: false, code: err.code, message: err.message };
    }
    if (err instanceof AlarmRaised) {
      return { ok: false, code: 9, message: `alarm ${err.alarm.code}: ${err.alarm.text}` };
    }
    const msg = err instanceof Error ? err.message : String(err);
    this.recorder.events.push({ atMs: this.clockMs, kind: "error", code: 20, text: msg, line });
    return { ok: false, code: 20, message: msg };
  }

  private raiseAlarm(a: AlarmInfo, throwIt = true): void {
    if (this.current?.kind === "move") this.finishMove(this.current, true);
    this.alarm = a;
    this.queue = [];
    this.current = null;
    this.velocity = 0;
    this.spindleTarget = 0;
    this.spindleDir = 0;
    this.plannedRpm = 0;
    this.homing = false;
    this.atcState = 0;
    this.plan = { ...this.pos };
    this.recorder.events.push({ atMs: this.clockMs, kind: "alarm", code: a.code, text: a.text });
    for (const l of this.listeners) l.alarm?.(a);
    if (throwIt) throw new AlarmRaised(a);
  }

  private resetModal(): void {
    this.motionMode = 0;
    this.absolute = true;
    this.arcAbsolute = false;
    this.plane = 17;
    this.wcsIndex = 0;
    this.g92 = zero();
  }

  private *execLine(text: string): GenStep {
    const line = parseGcodeLine(text);
    for (const c of line.comments) this.handleComment(c);
    if (line.system !== undefined) {
      yield* this.execSystem(line.system);
      return;
    }
    if (line.words.length === 0) {
      if (/[A-Za-z]/.test(text.replace(/\([^)]*\)/g, "").replace(/;.*$/, ""))) throw new GcodeError(1);
      return;
    }
    const ms = line.words.filter((w) => w.letter === "M").map((w) => w.value);
    if (this.alarm && !ms.includes(999)) throw new GcodeError(9);
    yield* this.execGcode(line);
  }

  private handleComment(c: string): void {
    // CAM tool header: (TOOL T1 D0.2 VBIT free text)
    const m = /^TOOL\s+T(\d+)\s+D([\d.]+)\s*(\w+)?\s*(.*)$/i.exec(c);
    if (!m) return;
    const n = Number(m[1]);
    const diameter = Number(m[2]);
    const kind = (m[3] ?? "endmill").toLowerCase();
    let name = (m[4] ?? "").trim() || `T${n}`;
    const manual = /^MANUAL\b/i.test(name);
    if (manual) name = name.replace(/^MANUAL\s*/i, "") || `T${n}`;
    const rack = this.tools.get(n);
    const sim: SimTool = {
      ...(manual ? { manual: true } : {}),
      number: n,
      lengthOffset: rack?.lengthOffset ?? 1 + ((n * 0.737) % 2.5),
      diameter,
      kind: kind === "vbit" || kind === "drill" || kind === "probe" ? kind : "endmill",
      name,
    };
    this.tools.set(n, sim);
    this.recorder.tools.set(n, { number: n, diameter, kind: sim.kind, name });
  }

  private *execSystem(cmd: string): GenStep {
    const c = cmd.trim();
    const upper = c.toUpperCase();
    if (upper === "$H") {
      yield* this.home();
      return;
    }
    if (upper === "$X") {
      if (this.alarm) this.emitMessage("Caution: Unlocked");
      this.alarm = null;
      return;
    }
    if (upper.startsWith("$J=")) {
      if (this.alarm) throw new GcodeError(9);
      yield* this.jog(c.slice(3));
      return;
    }
    if (/^\$\d+=/.test(c) || upper === "$$" || upper === "$#" || upper === "$G" || upper === "$I" || upper === "$N" || upper === "$C") {
      return; // queries / settings are answered by the protocol front-end
    }
    throw new GcodeError(3);
  }

  private num(line: ParsedLine, letter: string): number | undefined {
    return line.words.find((w) => w.letter === letter)?.value;
  }

  private scale(): number {
    return this.inch ? 25.4 : 1;
  }

  private *execGcode(line: ParsedLine): GenStep {
    const gs = line.words.filter((w) => w.letter === "G");
    const ms = line.words.filter((w) => w.letter === "M").map((w) => w.value);
    for (const w of line.words) {
      if (!"GMXYZIJKRFSTPLHNABCDEOQ".includes(w.letter)) throw new GcodeError(20, `unsupported word ${w.letter}`);
      if (!Number.isFinite(w.value)) throw new GcodeError(2);
    }
    for (const w of gs) {
      if (!KNOWN_G.has(w.value)) throw new GcodeError(20, `unsupported G${w.text}`);
    }
    const g = (v: number) => gs.some((w) => Math.abs(w.value - v) < 1e-6);
    const gText = (t: string) => gs.some((w) => w.text === t || Number(w.text) === Number(t));

    // ---- non-motion modal words ----
    const f = this.num(line, "F");
    if (f !== undefined) this.feed = f * this.scale();
    const s = this.num(line, "S");
    const t = this.num(line, "T");
    if (t !== undefined) this.selectedTool = t;
    if (g(20)) this.inch = true;
    if (g(21)) this.inch = false;
    if (g(90)) this.absolute = true;
    if (g(91)) this.absolute = false;
    if (gText("90.1")) this.arcAbsolute = true;
    if (gText("91.1")) this.arcAbsolute = false;
    if (g(17)) this.plane = 17;
    if (g(18)) this.plane = 18;
    if (g(19)) this.plane = 19;
    if (g(93)) throw new GcodeError(20, "G93 inverse time feed is not supported");
    for (let i = 0; i < 6; i++) if (g(54 + i)) this.wcsIndex = i;

    // ---- M codes (spindle, aux, tool, program flow) ----
    for (const m of ms) {
      if (s !== undefined && m !== 220 && m !== 223 && m !== 325) this.spindleS = s;
      yield* this.execM(m, line);
    }
    if (s !== undefined && ms.length === 0) {
      this.spindleS = s;
      if (this.spindleDir !== 0) yield* this.setSpindle(this.spindleDir, s);
    }

    // ---- G4 dwell ----
    if (g(4)) {
      const p = this.num(line, "P") ?? 0;
      yield* this.enqueue({ kind: "dwell", ms: p * 1000, elapsed: 0, category: "dwell" });
    }

    // ---- tool length offsets ----
    if (gText("43.1")) {
      yield* this.waitIdle();
      this.tlo = (this.num(line, "Z") ?? 0) * this.scale();
      return;
    }
    if (g(43)) {
      const h = this.num(line, "H") ?? this.currentTool;
      const v = this.toolTable.get(h);
      if (v === undefined) throw new GcodeError(37, `no measured length for tool ${h}`);
      yield* this.waitIdle();
      this.tlo = v;
    }
    if (g(49)) {
      yield* this.waitIdle();
      this.tlo = 0;
    }

    // ---- coordinate system commands ----
    if (g(10)) {
      yield* this.g10(line);
      return;
    }
    if (gText("92.1")) {
      this.g92 = zero();
      return;
    }
    if (g(92)) {
      yield* this.waitIdle();
      const w = this.workPos(this.plan);
      for (const a of AXES) {
        const v = this.num(line, a.toUpperCase());
        if (v !== undefined) this.g92[a] += w[a] - v * this.scale();
      }
      return;
    }
    if (gText("28.1")) {
      yield* this.waitIdle();
      this.g28 = { ...this.plan };
      return;
    }
    if (gText("30.1")) {
      yield* this.waitIdle();
      this.g30 = { ...this.plan };
      return;
    }
    if (gText("28.2")) {
      yield* this.home();
      return;
    }
    if (g(28) || g(30)) {
      yield* this.goPredefined(line, g(28) ? this.g28 : this.g30);
      return;
    }
    if (g(32)) {
      yield* this.autolevel(line);
      return;
    }
    const probeWord = gs.find((w) => w.value >= 38 && w.value < 39);
    if (probeWord) {
      yield* this.probeCycle(line, probeWord.text);
      return;
    }

    // ---- motion ----
    for (const m of [0, 1, 2, 3, 80]) if (g(m)) this.motionMode = m;
    const hasAxis = AXES.some((a) => this.num(line, a.toUpperCase()) !== undefined);
    if (!hasAxis) {
      const ijk = ["I", "J", "K"].some((l) => this.num(line, l) !== undefined);
      const fullCircle = (g(2) || g(3)) && ijk;
      if (!fullCircle) return; // modal-only words
    }
    if (this.motionMode === 80) throw new GcodeError(26);
    const g53 = g(53);
    const target = this.targetFrom(line, g53);
    this.checkSoftLimits(target);
    if (this.motionMode === 0) {
      yield* this.queueLine(target, { rapid: true, category: "rapid" });
    } else if (this.motionMode === 1) {
      if (this.feed <= 0) throw new GcodeError(22);
      const horizontal = Math.abs(target.x - this.plan.x) + Math.abs(target.y - this.plan.y) > 1e-9;
      yield* this.queueLine(target, { rapid: false, category: horizontal ? "cut" : "plunge" });
    } else {
      if (this.feed <= 0) throw new GcodeError(22);
      yield* this.queueArc(line, target, this.motionMode === 2);
    }
  }

  private workPos(logical: Vec3): Vec3 {
    const w = this.wco();
    return { x: logical.x - w.x, y: logical.y - w.y, z: logical.z - w.z };
  }

  private targetFrom(line: ParsedLine, g53: boolean): Vec3 {
    const sc = this.scale();
    const wco = this.wco();
    const t = { ...this.plan };
    for (const a of AXES) {
      const v = this.num(line, a.toUpperCase());
      if (v === undefined) continue;
      if (g53) t[a] = v * sc;
      else if (this.absolute) t[a] = v * sc + wco[a];
      else t[a] = this.plan[a] + v * sc;
    }
    return t;
  }

  private inTravel(p: Vec3, tol = 1e-6): boolean {
    const tr = this.preset.travel;
    return (
      p.x >= -tol && p.x <= tr.x + tol && p.y >= -tol && p.y <= tr.y + tol && p.z >= -tr.z - tol && p.z <= tol
    );
  }

  private checkSoftLimits(target: Vec3): void {
    if (!this.preset.softLimits) return;
    if (!this.inTravel(target)) this.raiseAlarm(ALARMS.softLimit);
  }

  private *g10(line: ParsedLine): GenStep {
    const l = this.num(line, "L");
    const p = this.num(line, "P") ?? 0;
    const idx = p === 0 ? this.wcsIndex : p - 1;
    if (idx < 0 || idx > 5) throw new GcodeError(20, "G10 P out of range");
    const sc = this.scale();
    const w = this.wcs[idx]!;
    if (l === 2) {
      for (const a of AXES) {
        const v = this.num(line, a.toUpperCase());
        if (v !== undefined) w[a] = v * sc;
      }
    } else if (l === 20) {
      yield* this.waitIdle();
      for (const a of AXES) {
        const v = this.num(line, a.toUpperCase());
        if (v === undefined) continue;
        // Set so that current work position == v.
        const tl = a === "z" ? this.tlo : 0;
        w[a] = this.plan[a] - this.g92[a] - tl - v * sc;
      }
    } else if (l === 1 || l === 10) {
      const h = p;
      const z = this.num(line, "Z");
      if (z !== undefined) this.toolTable.set(h, z * sc);
    } else throw new GcodeError(20, `G10 L${l} not supported`);
  }

  // ---------------------------------------------------------------------------------------
  // M codes
  // ---------------------------------------------------------------------------------------

  private *execM(m: number, line: ParsedLine): GenStep {
    const r = (v: number) => Math.abs(m - v) < 1e-6;
    if (r(3) || r(4)) {
      if (this.currentTool <= 0 && this.preset.atc.enabled) {
        this.recorder.warn("spindle started with no tool in the collet", this.clockMs);
      }
      yield* this.setSpindle(r(3) ? 3 : 4, this.spindleS);
    } else if (r(5)) {
      yield* this.setSpindle(0, 0);
    } else if (r(6)) {
      yield* this.toolChange(this.num(line, "T") ?? this.selectedTool);
    } else if (r(7)) yield* this.setOutputQueued(() => (this.outputs.mist = this.outputs.air = true));
    else if (r(8)) yield* this.setOutputQueued(() => (this.outputs.flood = this.outputs.vacuum = true));
    else if (r(9))
      yield* this.setOutputQueued(() => {
        this.outputs.flood = this.outputs.mist = false;
        this.outputs.vacuum = this.outputs.air = false;
      });
    else if (r(801)) yield* this.setOutputQueued(() => (this.outputs.vacuum = true));
    else if (r(802)) yield* this.setOutputQueued(() => (this.outputs.vacuum = false));
    else if (r(821)) yield* this.setOutputQueued(() => (this.outputs.light = true));
    else if (r(822)) yield* this.setOutputQueued(() => (this.outputs.light = false));
    else if (r(851)) yield* this.setOutputQueued(() => (this.outputs.extOut = true));
    else if (r(852)) yield* this.setOutputQueued(() => (this.outputs.extOut = false));
    else if (r(811) || r(812) || r(831) || r(832) || r(841) || r(842) || r(331) || r(332)) {
      // spindle fan, tool sensor, probe charger, auto chip clearing: accepted, no physics
    } else if (r(0) || r(1) || r(600)) {
      yield* this.waitIdle();
      this.emitMessage("Pause: program paused (M0)");
      if (!this.autoResume) {
        this.paused = true;
        while (this.paused) yield;
      }
    } else if (r(601)) {
      this.cycleStart();
    } else if (r(2) || r(30)) {
      yield* this.waitIdle();
      this.spindleTarget = 0;
      this.spindleDir = 0;
      this.plannedRpm = 0;
      this.outputs.flood = this.outputs.mist = false;
      this.resetModal();
      this.emitMessage("Program End");
    } else if (r(112)) {
      this.emergencyStop();
      throw new AlarmRaised(ALARMS.estop);
    } else if (r(999)) {
      this.alarm = null;
    } else if (r(220)) {
      const sv = this.num(line, "S");
      if (sv !== undefined) this.overrides.feed = Math.min(300, Math.max(10, sv));
    } else if (r(223)) {
      const sv = this.num(line, "S");
      if (sv !== undefined) this.overrides.spindle = Math.min(300, Math.max(10, sv));
    } else if (r(370)) {
      yield* this.waitIdle();
      this.comp = null;
    } else if (r(374)) {
      if (this.comp) this.savedMap = this.comp.toJSON();
    } else if (r(375)) {
      yield* this.waitIdle();
      if (!this.savedMap) throw new GcodeError(20, "no saved height map");
      this.comp = new HeightMap(this.savedMap);
    } else if (Math.abs(m - 490.1) < 1e-6) {
      yield* this.waitIdle();
      this.colletClamped = true;
      yield* this.dwellQueued(this.preset.atc.colletMs, "toolchange");
    } else if (Math.abs(m - 490.2) < 1e-6) {
      yield* this.waitIdle();
      if (this.spindleRpm > 1) throw new GcodeError(20, "cannot unclamp collet while spindle turns");
      this.colletClamped = false;
      yield* this.dwellQueued(this.preset.atc.colletMs, "toolchange");
    } else if (r(491)) {
      yield* this.calibrateTool();
    } else if (Math.abs(m - 493.2) < 1e-6) {
      yield* this.waitIdle();
      const tn = this.num(line, "T") ?? 0;
      this.currentTool = tn;
      this.tlo = this.toolTable.get(tn) ?? 0;
    } else if (r(400)) {
      yield* this.waitIdle();
    } else if (r(114)) {
      const p = this.workPos(this.plan);
      this.emitMessage(`C: X:${p.x.toFixed(4)} Y:${p.y.toFixed(4)} Z:${p.z.toFixed(4)}`);
    } else {
      throw new GcodeError(20, `unsupported M${m}`);
    }
  }

  private *setOutputQueued(fn: () => void): GenStep {
    yield* this.enqueue({ kind: "action", run: fn });
  }

  private *dwellQueued(ms: number, category: TimeCategory): GenStep {
    if (ms > 0) yield* this.enqueue({ kind: "dwell", ms, elapsed: 0, category });
  }

  private *setSpindle(dir: 0 | 3 | 4, rpm: number): GenStep {
    const sp = this.preset.spindle;
    const target = dir === 0 ? 0 : Math.min(sp.maxRpm, Math.max(sp.minRpm, rpm));
    if (dir !== 0 && rpm <= 0) throw new GcodeError(20, "spindle speed S must be > 0");
    if (dir !== 0 && !this.colletClamped) throw new GcodeError(20, "collet is unclamped");
    const prev = this.plannedRpm;
    this.plannedRpm = target;
    yield* this.enqueue({
      kind: "action",
      run: () => {
        this.spindleDir = dir;
        this.spindleTarget = target;
      },
    });
    if (dir !== 0 && target > prev) {
      // M3 waits for the spindle to reach speed before the next motion.
      const ms = ((target - prev) / sp.rampRpmPerS) * 1000;
      yield* this.dwellQueued(ms, "spindle");
    }
  }

  // ---------------------------------------------------------------------------------------
  // Queue helpers
  // ---------------------------------------------------------------------------------------

  private *enqueue(b: Block): GenStep {
    while (this.queue.length >= this.preset.plannerBlocks) yield;
    if (b.kind === "move") b.line = this.recorder.linesProcessed;
    this.queue.push(b);
    this.replanQueue();
    if (b.kind === "move") this.plan = { ...b.end };
  }

  private replanQueue(): void {
    const all: Block[] = this.current ? [this.current, ...this.queue] : [...this.queue];
    replan(all, this.preset.junctionDeviation, (b) => this.speedScale(b));
  }

  private *waitIdle(): GenStep {
    while (this.current || this.queue.length > 0) yield;
  }

  private *queueLine(
    target: Vec3,
    o: { rapid: boolean; category: TimeCategory; feed?: number; probe?: ProbeSpec },
  ): GenStep {
    const b = makeMove(
      this.plan,
      target,
      {
        feedMmMin: o.feed ?? this.feed,
        rapid: o.rapid,
        category: o.category,
        ...(o.probe ? { probe: o.probe } : {}),
      },
      this.limits,
    );
    if (!b) {
      if (o.probe) o.probe.onResult(false, { ...this.plan });
      return;
    }
    yield* this.enqueue(b);
  }

  private *queueArc(line: ParsedLine, target: Vec3, cw: boolean): GenStep {
    const sc = this.scale();
    const [a0, a1, lin]: [Axis, Axis, Axis] =
      this.plane === 17 ? ["x", "y", "z"] : this.plane === 18 ? ["z", "x", "y"] : ["y", "z", "x"];
    const offLetter: Record<Axis, string> = { x: "I", y: "J", z: "K" };
    const start = this.plan;
    let c0: number;
    let c1: number;
    const R = this.num(line, "R");
    if (R !== undefined) {
      const r = R * sc;
      const dx = target[a0] - start[a0];
      const dy = target[a1] - start[a1];
      const d = Math.hypot(dx, dy);
      if (d < 1e-9) throw new GcodeError(33);
      const h2 = r * r - (d / 2) ** 2;
      if (h2 < -1e-6) throw new GcodeError(33);
      let h = Math.sqrt(Math.max(0, h2)) / d;
      if (!cw) h = -h;
      if (r < 0) h = -h;
      c0 = start[a0] + dx / 2 - h * dy;
      c1 = start[a1] + dy / 2 + h * dx;
    } else {
      const i = (this.num(line, offLetter[a0]) ?? 0) * sc;
      const j = (this.num(line, offLetter[a1]) ?? 0) * sc;
      if (this.arcAbsolute) {
        const wco = this.wco();
        c0 = i + wco[a0];
        c1 = j + wco[a1];
      } else {
        c0 = start[a0] + i;
        c1 = start[a1] + j;
      }
    }
    const rs = Math.hypot(start[a0] - c0, start[a1] - c1);
    const re = Math.hypot(target[a0] - c0, target[a1] - c1);
    if (Math.abs(rs - re) > 0.005 + 0.001 * rs) throw new GcodeError(33);
    const th0 = Math.atan2(start[a1] - c1, start[a0] - c0);
    const th1 = Math.atan2(target[a1] - c1, target[a0] - c0);
    let sweep = th1 - th0;
    if (cw) {
      if (sweep >= -1e-9) sweep -= 2 * Math.PI;
    } else if (sweep <= 1e-9) sweep += 2 * Math.PI;
    const tol = 0.002;
    const segLen = Math.max(0.05, 2 * Math.sqrt(Math.max(tol * (2 * rs - tol), 1e-9)));
    const n = Math.max(1, Math.ceil((Math.abs(sweep) * rs) / segLen));
    const dz = target[lin] - start[lin];
    for (let k = 1; k <= n; k++) {
      const th = th0 + (sweep * k) / n;
      const p: Vec3 = { ...start };
      if (k === n) Object.assign(p, target);
      else {
        p[a0] = c0 + rs * Math.cos(th);
        p[a1] = c1 + rs * Math.sin(th);
        p[lin] = start[lin] + (dz * k) / n;
      }
      this.checkSoftLimits(p);
      yield* this.queueLine(p, { rapid: false, category: "cut" });
    }
  }

  // ---------------------------------------------------------------------------------------
  // Sync cycles: homing, jog, probe, autolevel, tool change
  // ---------------------------------------------------------------------------------------

  private *home(): GenStep {
    yield* this.waitIdle();
    this.alarm = null;
    this.homing = true;
    const h = this.preset.home;
    const rate = this.preset.homingRate;
    try {
      yield* this.queueLine({ ...this.plan, z: h.z }, { rapid: false, feed: rate, category: "homing" });
      yield* this.queueLine({ x: h.x, y: h.y, z: h.z }, { rapid: false, feed: rate, category: "homing" });
      yield* this.dwellQueued(250, "homing"); // second, slow seek + pull-off
      yield* this.waitIdle();
    } finally {
      this.homing = false;
    }
    this.pos = { ...h };
    this.plan = { ...h };
    this.homed = true;
  }

  private *jog(body: string): GenStep {
    const line = parseGcodeLine(body);
    const gs = line.words.filter((w) => w.letter === "G").map((w) => w.value);
    if (line.words.some((w) => w.letter === "M")) throw new GcodeError(16);
    const sc = gs.includes(20) ? 25.4 : gs.includes(21) ? 1 : this.scale();
    const rel = gs.includes(91) ? true : gs.includes(90) ? false : !this.absolute;
    const g53 = gs.includes(53);
    const f = this.num(line, "F");
    if (f === undefined) throw new GcodeError(22);
    const wco = this.wco();
    const t = { ...this.plan };
    for (const a of AXES) {
      const v = this.num(line, a.toUpperCase());
      if (v === undefined) continue;
      t[a] = rel ? this.plan[a] + v * sc : g53 ? v * sc : v * sc + wco[a];
    }
    if (this.preset.softLimits && !this.inTravel(t)) throw new GcodeError(15);
    this.jogging = true;
    yield* this.queueLine(t, { rapid: false, feed: f * sc, category: "jog" });
  }

  private contact(p: Vec3, input: "surface" | "setter"): boolean {
    const tip = this.toolTip(p);
    if (input === "setter") {
      const top = this.world.setterAt(p.x, p.y);
      return top !== null && tip <= top;
    }
    return tip <= this.world.surfaceAt(p.x, p.y).z;
  }

  /** Probe from the current planned position toward target. Returns the hit (logical) or null. */
  private *probeMove(
    target: Vec3,
    feed: number,
    mode: "toward" | "away",
    input: "surface" | "setter",
    category: TimeCategory,
  ): Generator<void, Vec3 | null, void> {
    yield* this.waitIdle();
    const startContact = this.contact(this.actual(this.plan), input);
    if ((mode === "toward" && startContact) || (mode === "away" && !startContact)) {
      this.raiseAlarm(ALARMS.probeInitial);
    }
    let result: { hit: boolean; at: Vec3 } | null = null;
    yield* this.queueLine(target, {
      rapid: false,
      feed,
      category,
      probe: { mode, failAlarm: false, input, onResult: (hit, at) => (result = { hit, at }) },
    });
    yield* this.waitIdle();
    const r = result as { hit: boolean; at: Vec3 } | null;
    this.plan = { ...this.pos };
    if (!r || !r.hit) return null;
    return r.at;
  }

  private *probeCycle(line: ParsedLine, code: string): GenStep {
    const variant = Number(code);
    const feed = this.num(line, "F") !== undefined ? this.feed : this.feed || 100;
    if (feed <= 0) throw new GcodeError(22);
    yield* this.waitIdle();
    const target = this.targetFrom(line, false);
    this.checkSoftLimits(target);
    const toward = variant < 38.35 || Math.abs(variant - 38.6) < 1e-6;
    const failAlarm = Math.abs(variant - 38.2) < 1e-6 || Math.abs(variant - 38.4) < 1e-6 || Math.abs(variant - 38.6) < 1e-6;
    const input = Math.abs(variant - 38.6) < 1e-6 ? "setter" : "surface";
    const hit = yield* this.probeMove(target, feed, toward ? "toward" : "away", input, "probe");
    const at = hit ?? { ...this.pos };
    this.probeResult = { pos: at, hit: hit !== null };
    const a = this.actual(at);
    this.recorder.probes.push({ x: a.x, y: a.y, z: this.toolTip(a), kind: input === "setter" ? "setter" : "surface", hit: hit !== null });
    for (const l of this.listeners) l.probe?.(at, hit !== null);
    if (!hit && failAlarm) this.raiseAlarm(ALARMS.probeFail);
  }

  /**
   * G32 X<x0> Y<y0> A<width> B<height> I<nx> J<ny> [H<start height>] [F<feed>] [D<max depth>]
   * Probes a grid (work coordinates) and enables bilinear Z compensation from the result.
   * Without X/Y/A/B it falls back to the stock area (Smoothie-like "use configured grid").
   */
  private *autolevel(line: ParsedLine): GenStep {
    yield* this.waitIdle();
    const sc = this.scale();
    const wco = this.wco();
    const st = this.preset.stock;
    const x0 = (this.num(line, "X") ?? (st.origin.x + 5 - wco.x) / sc) * sc;
    const y0 = (this.num(line, "Y") ?? (st.origin.y + 5 - wco.y) / sc) * sc;
    const w = (this.num(line, "A") ?? (st.width - 10) / sc) * sc;
    const h = (this.num(line, "B") ?? (st.height - 10) / sc) * sc;
    const nx = Math.max(2, Math.round(this.num(line, "I") ?? 5));
    const ny = Math.max(2, Math.round(this.num(line, "J") ?? 5));
    const startH = (this.num(line, "H") ?? 2) * sc;
    const depth = (this.num(line, "D") ?? 5) * sc;
    const feed = (this.num(line, "F") ?? 60) * sc;
    if (nx * ny > 400) throw new GcodeError(20, "autolevel grid too large (max 400 points)");
    this.comp = null;
    this.atcState = 6;
    const values: number[] = new Array(nx * ny).fill(0);
    try {
      for (let j = 0; j < ny; j++) {
        for (let k = 0; k < nx; k++) {
          const i = j % 2 === 0 ? k : nx - 1 - k; // serpentine
          const wx = x0 + (nx > 1 ? (w * i) / (nx - 1) : 0);
          const wy = y0 + (ny > 1 ? (h * j) / (ny - 1) : 0);
          const above: Vec3 = { x: wx + wco.x, y: wy + wco.y, z: startH + wco.z };
          this.checkSoftLimits(above);
          yield* this.queueLine({ ...this.plan, z: above.z }, { rapid: true, category: "autolevel" });
          yield* this.queueLine(above, { rapid: true, category: "autolevel" });
          const hit = yield* this.probeMove({ ...above, z: above.z - depth }, feed, "toward", "surface", "autolevel");
          if (!hit) {
            this.atcState = 0;
            this.raiseAlarm(ALARMS.probeFail);
            return;
          }
          values[j * nx + i] = hit.z - wco.z;
          this.recorder.probes.push({ x: hit.x, y: hit.y, z: this.toolTip(hit), kind: "grid", hit: true });
          yield* this.queueLine(above, { rapid: true, category: "autolevel" });
        }
      }
      yield* this.waitIdle();
    } finally {
      this.atcState = 0;
    }
    const map: HeightMapData = {
      originX: x0 + wco.x,
      originY: y0 + wco.y,
      stepX: nx > 1 ? w / (nx - 1) : 0,
      stepY: ny > 1 ? h / (ny - 1) : 0,
      nx,
      ny,
      values,
    };
    this.comp = new HeightMap(map);
    this.recorder.heightMap = map;
    const rg = this.comp.range();
    this.emitMessage(`Autolevel: ${nx}x${ny} grid, surface range ${(rg.max - rg.min).toFixed(4)} mm, compensation on`);
  }

  private *goPredefined(line: ParsedLine, stored: Vec3): GenStep {
    const hasAxis = AXES.some((a) => this.num(line, a.toUpperCase()) !== undefined);
    if (hasAxis) {
      const mid = this.targetFrom(line, false);
      this.checkSoftLimits(mid);
      yield* this.queueLine(mid, { rapid: true, category: "rapid" });
    }
    const safeZ = Math.max(this.plan.z, stored.z);
    yield* this.queueLine({ ...this.plan, z: safeZ }, { rapid: true, category: "rapid" });
    yield* this.queueLine({ x: stored.x, y: stored.y, z: safeZ }, { rapid: true, category: "rapid" });
    yield* this.queueLine({ ...stored }, { rapid: true, category: "rapid" });
  }

  private *calibrateTool(): GenStep {
    yield* this.waitIdle();
    const ts = this.preset.toolSetter;
    const atc = this.preset.atc;
    const tool = this.tools.get(this.currentTool);
    if (this.currentTool <= 0 || !tool) throw new GcodeError(37, "no tool to calibrate");
    const prevTlo = this.tlo;
    this.tlo = 0;
    const savedComp = this.comp;
    this.comp = null;
    this.atcState = 3;
    try {
      yield* this.queueLine({ ...this.plan, z: atc.clearanceZ }, { rapid: true, category: "toolchange" });
      yield* this.queueLine({ x: ts.x, y: ts.y, z: atc.clearanceZ }, { rapid: true, category: "toolchange" });
      const approach = ts.topZ + tool.lengthOffset + 8;
      yield* this.queueLine({ x: ts.x, y: ts.y, z: approach }, { rapid: true, category: "toolchange" });
      const fast = yield* this.probeMove({ x: ts.x, y: ts.y, z: ts.topZ - 10 }, 600, "toward", "setter", "toolchange");
      if (!fast) this.raiseAlarm(ALARMS.atcCalibrate);
      yield* this.queueLine({ ...this.plan, z: this.plan.z + 1 }, { rapid: true, category: "toolchange" });
      const slow = yield* this.probeMove({ x: ts.x, y: ts.y, z: ts.topZ - 10 }, 50, "toward", "setter", "toolchange");
      if (!slow) this.raiseAlarm(ALARMS.atcCalibrate);
      const tlo = slow!.z - ts.topZ;
      this.toolTable.set(this.currentTool, tlo);
      this.recorder.probes.push({ x: ts.x, y: ts.y, z: ts.topZ, kind: "setter", hit: true });
      yield* this.queueLine({ ...this.plan, z: atc.clearanceZ }, { rapid: true, category: "toolchange" });
      yield* this.waitIdle();
      this.tlo = tlo;
      this.emitMessage(`TLO T${this.currentTool} = ${tlo.toFixed(4)} mm`);
    } catch (e) {
      this.tlo = prevTlo;
      throw e;
    } finally {
      this.comp = savedComp;
      this.atcState = 0;
    }
  }

  /** Pause for the operator (manual tool change on an ATC machine); auto-resumes in run mode. */
  private *operatorToolChange(what: string): GenStep {
    this.atcState = 9;
    this.emitMessage(`Manual tool change: ${what} and resume`);
    this.recorder.manualToolChanges++;
    if (!this.autoResume) {
      this.paused = true;
      while (this.paused) yield;
    }
  }

  private *toolChange(n: number): GenStep {
    yield* this.waitIdle();
    const from = this.currentTool;
    if (n === from && n > 0 && this.toolTable.has(n)) {
      this.tlo = this.toolTable.get(n)!;
      return;
    }
    const atc = this.preset.atc;
    if (n > 0 && !this.tools.has(n)) this.raiseAlarm(ALARMS.atcTool);
    // Spindle must be stopped first (wait for the ramp-down).
    if (this.spindleRpm > 0 || this.spindleTarget > 0) {
      const ms = (this.spindleRpm / this.preset.spindle.rampRpmPerS) * 1000;
      yield* this.setSpindle(0, 0);
      yield* this.dwellQueued(ms, "toolchange");
      yield* this.waitIdle();
    }
    if (!atc.enabled) {
      // Manual tool change: wait for the operator, then measure the new tool.
      this.atcState = 9;
      this.emitMessage(`Tool change: insert T${n} and resume`);
      if (!this.autoResume) {
        this.paused = true;
        while (this.paused) yield;
      }
      this.currentTool = n;
      this.atcState = 0;
    } else {
      const savedComp = this.comp;
      this.comp = null;
      this.tlo = 0;
      try {
        yield* this.queueLine({ ...this.plan, z: atc.clearanceZ }, { rapid: true, category: "toolchange" });
        // Manual fallback: a tool flagged MANUAL in the CAM header that has no rack slot is swapped by
        // the operator (pause + message), and a manual tool in the spindle is removed the same way.
        const fromManual = from > 0 && !atc.slots[from - 1] && this.tools.get(from)?.manual === true;
        const toManual = n > 0 && !atc.slots[n - 1] && this.tools.get(n)?.manual === true;
        if (fromManual && !toManual) {
          // The manual tool leaves the spindle by hand; the next tool then comes from the rack.
          yield* this.operatorToolChange(`remove T${from}`);
        }
        if (fromManual) this.currentTool = -1;
        if (from > 0 && !fromManual) {
          const slot = atc.slots[from - 1];
          if (!slot) this.raiseAlarm(ALARMS.atcTool);
          this.atcState = 1;
          yield* this.queueLine({ x: slot!.x, y: slot!.y, z: atc.clearanceZ }, { rapid: true, category: "toolchange" });
          yield* this.queueLine({ x: slot!.x, y: slot!.y, z: atc.slotZ + 10 }, { rapid: true, category: "toolchange" });
          yield* this.queueLine({ x: slot!.x, y: slot!.y, z: atc.slotZ }, { rapid: false, feed: 600, category: "toolchange" });
          yield* this.waitIdle();
          this.colletClamped = false;
          yield* this.dwellQueued(atc.colletMs, "toolchange");
          yield* this.queueLine({ x: slot!.x, y: slot!.y, z: atc.clearanceZ }, { rapid: true, category: "toolchange" });
          yield* this.waitIdle();
          this.currentTool = -1;
          this.colletClamped = true;
        }
        if (toManual) {
          const insert = `insert T${n} (${this.tools.get(n)?.name ?? ""})`;
          yield* this.operatorToolChange(fromManual ? `remove T${from}, ${insert}` : insert);
          this.currentTool = n;
        } else if (n > 0) {
          const slot = atc.slots[n - 1];
          if (!slot) this.raiseAlarm(ALARMS.atcTool);
          this.atcState = 2;
          yield* this.queueLine({ x: slot!.x, y: slot!.y, z: atc.clearanceZ }, { rapid: true, category: "toolchange" });
          this.colletClamped = false;
          yield* this.dwellQueued(atc.colletMs, "toolchange");
          yield* this.queueLine({ x: slot!.x, y: slot!.y, z: atc.slotZ + 10 }, { rapid: true, category: "toolchange" });
          yield* this.queueLine({ x: slot!.x, y: slot!.y, z: atc.slotZ }, { rapid: false, feed: 600, category: "toolchange" });
          yield* this.waitIdle();
          this.colletClamped = true;
          yield* this.dwellQueued(atc.colletMs, "toolchange");
          yield* this.queueLine({ x: slot!.x, y: slot!.y, z: atc.clearanceZ }, { rapid: true, category: "toolchange" });
          yield* this.waitIdle();
          this.currentTool = n;
        } else {
          this.currentTool = n;
        }
      } finally {
        this.comp = savedComp;
        this.atcState = 0;
      }
    }
    this.recorder.toolChanges.push({ atMs: this.clockMs, from, to: n, tlo: null });
    if (n > 0) {
      yield* this.calibrateTool();
      const last = this.recorder.toolChanges.at(-1);
      if (last) last.tlo = this.tlo;
    }
    this.selectedTool = n;
  }

  // =====================================================================================
  // Executor
  // =====================================================================================

  private speedScale(b: MoveBlock): number {
    if (b.rapid) return this.overrides.rapid / 100;
    if (b.category === "jog" || b.category === "homing" || b.category === "toolchange" || b.probe) return 1;
    return this.overrides.feed / 100;
  }

  /** Virtual time inside the current tick (for trace timestamps). */
  private nowMs(): number {
    return this.clockMs + (this.tickDt - this.tickRem) * 1000;
  }

  private tick(dt: number): void {
    this.pumpInterpreter();
    this.updateSpindle(dt);
    let rem = dt;
    this.tickDt = dt;
    this.tickRem = dt;
    let guard = 0;
    while (rem > 1e-12 && guard++ < 10000) {
      this.tickRem = rem;
      if (this.alarm && !this.current && this.queue.length === 0) break;
      if (!this.current) {
        const next = this.queue.shift();
        if (!next) break;
        this.current = next;
        this.currentStartActual = this.actual();
        this.currentStartMs = this.nowMs();
        if (next.kind === "move") this.replanQueue();
      }
      const b = this.current;
      if (b.kind === "action") {
        b.run();
        this.current = null;
        continue;
      }
      if (b.kind === "dwell") {
        if (this.holdRequested) {
          this.recorder.addTime("hold", rem * 1000);
          rem = 0;
          break;
        }
        const use = Math.min(rem * 1000, b.ms - b.elapsed);
        b.elapsed += use;
        this.recorder.addTime(b.category, use);
        rem -= use / 1000;
        if (b.elapsed >= b.ms - 1e-9) this.current = null;
        continue;
      }
      // move
      const vTarget = this.holdRequested ? 0 : b.vNominal * this.speedScale(b);
      if (this.holdRequested && this.velocity <= 1e-9) {
        this.velocity = 0;
        this.recorder.addTime("hold", rem * 1000);
        rem = 0;
        break;
      }
      const prev = { ...this.pos };
      const r = stepMove(b, this.velocity, rem, vTarget);
      b.done += r.ds;
      this.pos = r.finished ? { ...b.end } : lerp(b.start, b.end, b.done / b.length);
      this.velocity = r.v;
      this.recorder.addTime(b.category, r.used * 1000);
      rem -= r.used;
      this.tickRem = rem;
      if (b.probe && this.checkProbe(b, prev)) {
        this.current = null;
        continue;
      }
      if (this.preset.hardLimits && !this.inTravel(this.pos, 0.001)) {
        this.raiseAlarm(ALARMS.hardLimit, false);
        break;
      }
      if (r.finished) {
        this.finishMove(b, false);
        if (b.probe) b.probe.onResult(false, { ...this.pos });
        this.current = null;
        if (b.category === "jog" && !this.queue.some((q) => q.kind === "move" && q.category === "jog")) this.jogging = false;
      }
    }
    if (!this.current && this.queue.length === 0) this.velocity = 0;
    this.clockMs += dt * 1000;
    this.pumpInterpreter();
  }

  private checkProbe(b: MoveBlock, prev: Vec3): boolean {
    const spec = b.probe!;
    const touching = this.contact(this.actual(), spec.input);
    const triggered = spec.mode === "toward" ? touching : !touching;
    if (!triggered) return false;
    // Bisect between prev and the current position for the exact trigger point.
    let lo = prev;
    let hi = { ...this.pos };
    for (let i = 0; i < 30; i++) {
      const mid = lerp(lo, hi, 0.5);
      const t = this.contact(this.actual(mid), spec.input);
      if ((spec.mode === "toward" ? t : !t) === true) hi = mid;
      else lo = mid;
    }
    this.pos = hi;
    this.velocity = 0;
    this.finishMove(b, true);
    spec.onResult(true, { ...hi });
    return true;
  }

  /** Record the executed part of a move into the trace and account cut depth. */
  private finishMove(b: MoveBlock, interrupted: boolean): void {
    const a = this.currentStartActual ?? this.actual(b.start);
    const endLogical = interrupted ? this.pos : b.end;
    const e = this.actual(endLogical);
    const startLogical = interrupted ? lerp(b.start, b.end, 0) : b.start;
    const spindleOn = this.spindleRpm > 0.5 * Math.max(1, this.spindleTarget) && this.spindleTarget > 0;
    const cutting = this.accountCut(b, startLogical, endLogical, spindleOn);
    this.recorder.segments.push({
      a,
      b: e,
      tool: this.currentTool,
      category: b.category,
      rapid: b.rapid,
      cutting,
      t0: this.currentStartMs ?? this.nowMs(),
      t1: this.nowMs(),
      ...(b.line !== undefined ? { line: b.line } : {}),
    });
    this.currentStartActual = null;
    this.currentStartMs = null;
  }

  private accountCut(b: MoveBlock, s: Vec3, e: Vec3, spindleOn: boolean): boolean {
    const tool = this.tools.get(this.currentTool);
    if (this.currentTool <= 0 || !tool) return false;
    const L = Math.hypot(e.x - s.x, e.y - s.y, e.z - s.z);
    const lateral = Math.hypot(e.x - s.x, e.y - s.y);
    const n = Math.max(1, Math.min(2000, Math.ceil(L / 0.25)));
    let anyCut = false;
    let plungeDepth = 0;
    const rec = this.recorder.depthFor(this.currentTool);
    for (let i = lateral > 1e-9 ? 1 : n; i <= n; i++) {
      const p = this.actual(lerp(s, e, i / n));
      const surf = this.world.surfaceAt(p.x, p.y);
      const tip = p.z - tool.lengthOffset;
      const depth = surf.z - tip;
      if (depth <= 1e-6) continue;
      anyCut = true;
      if (lateral > 1e-9) {
        rec.lateral.add(depth);
        rec.surface.add(surf.z - this.world.boardTop);
      } else if (i === n) {
        rec.plunge.add(depth);
        plungeDepth = depth;
      }
      if (b.rapid && b.category !== "toolchange") this.recorder.warn("rapid (G0) move below the material surface", this.clockMs);
      if (!spindleOn && !b.probe) this.recorder.warn("feed move into material with the spindle stopped", this.clockMs);
      const bottom = this.world.boardBottomAt(p.x, p.y);
      if (tip < bottom - 1.0) this.recorder.warn("cut more than 1 mm into the spoilboard", this.clockMs);
    }
    if (anyCut) {
      if (lateral > 1e-9) {
        rec.cutLength += lateral;
        // A drill moving sideways in the material is milling a (G85) slot.
        if (tool.kind === "drill") this.recorder.addSlotCut(this.actual(s), this.actual(e), this.currentTool, this.nowMs());
      } else if (tool.kind === "drill") this.recorder.addDrillHit(e.x, e.y, this.currentTool, this.nowMs(), plungeDepth);
      if (!this.recorder.workOffset) this.recorder.workOffset = { ...this.wco(), z: this.wco().z - this.tlo };
      this.recorder.compensated ||= this.comp !== null;
    }
    return anyCut;
  }

  private updateSpindle(dt: number): void {
    const target = this.spindleTarget * (this.spindleTarget > 0 ? this.overrides.spindle / 100 : 1);
    const d = target - this.spindleRpm;
    if (Math.abs(d) < 0.5) {
      this.spindleRpm = target;
      return;
    }
    const step = this.preset.spindle.rampRpmPerS * dt;
    this.spindleRpm += Math.sign(d) * Math.min(Math.abs(d), step);
  }

  // ---- direct (non G-code) helpers used by protocol dialects ----

  setFeedOverride(pct: number): void {
    this.overrides.feed = Math.min(200, Math.max(10, pct));
    this.replanQueue();
  }

  setRapidOverride(pct: number): void {
    this.overrides.rapid = pct;
    this.replanQueue();
  }

  setSpindleOverride(pct: number): void {
    this.overrides.spindle = Math.min(200, Math.max(10, pct));
  }

  /** Soft-limit envelope in machine coordinates (used by protocol LPKF !SR). */
  travel(): { x: [number, number]; y: [number, number]; z: [number, number] } {
    const t = this.preset.travel;
    return { x: [0, t.x], y: [0, t.y], z: [-t.z, 0] };
  }
}
