/**
 * G-code subset → ProtoMat commands (legacy syntax shown below). The machine works in machine
 * coordinates; the work origin (G10 L2/L20, setWorkOrigin) is kept on the host.
 *
 *   G0/G1 XY        → PA x,y   (rapid = head up "PU", feed = head down "PD" at the current Z)
 *   G0 Z            → !ZP z,3 ; PU        (free-drive height, head up = rapid Z)
 *   G1 Z            → !ZA z,3 ; PD        (working height, head down = feed Z)
 *   G2/G3 (IJ or R) → AA cx,cy,±deg       (positive = counter-clockwise)
 *   F               → VS v ; !VZ v,3      (µm/s)
 *   M3 S / M5       → dialect.spindle()   M6 T → dialect.toolChange() + sync
 *   M8/M801 / M9/M802 → !WR 403,1 / 0     (vacuum = OUT_3; M9 also means "vacuum off")
 *   G10 L2 P1 / L20 P1 → host-side work origin; G4 P → sync + host dwell; $H → home + sync
 *   ignored: G17 G21 G40 G43 G49 G54 G61 G64 G80 G90 G91 G94 M2 M30 M7 M821 M822 $X, comments
 *   rejected (ToolError "unavailable"): probing G38.x, autolevel G32, G28/G30, G92, G18/G19,
 *   G55–G59, G93, M0/M1, M4, other M codes. G20 (inch) is converted.
 * Moves with both XY and Z go Z-up first, or XY first then Z-down.
 */
import { ToolError, assertPointWithinTravel, parseGcodeLine, wordValue, type ParsedLine } from "@fab-mill/core";
import { LPKF_MODELS, type Travel, type Vec3 } from "@fab-mill/protocol";
import {
  AA,
  Axis,
  LpkfPorts,
  PA,
  PD,
  PU,
  VS,
  VZ,
  WR,
  ZA,
  ZP,
  feedToUmPerS,
  mmToSteps,
} from "./commands";
import type { Smcu4Dialect } from "./dialect";

export type TranslateStep =
  | { kind: "cmd"; command: string }
  /** Flush, wait until the machine is idle, then re-read the position. */
  | { kind: "sync"; reason: string }
  /** Host-side dwell (after a sync). */
  | { kind: "dwell"; ms: number }
  | { kind: "message"; text: string };

export interface TranslatorOptions {
  dialect: Smcu4Dialect;
  travel?: Travel;
  stepsPerMm: number;
  /** Machine coordinates of work zero. */
  origin: Vec3;
  /** Current machine position. */
  pos: Vec3;
  /** Tool in the spindle and spindle speed at the start (default 0). */
  tool?: number;
  spindleRpm?: number;
}

const EPS = 1e-6;
const unavailable = (raw: string, why: string) =>
  new ToolError("unavailable", `LPKF: ${why}: "${raw.trim()}"`);

export class GcodeTranslator {
  readonly origin: Vec3;
  pos: Vec3;
  headDown = false;
  /** What the machine should be doing once the translated commands ran. */
  readonly machine = { tool: 0, spindleRpm: 0 };
  private absolute = true;
  private arcAbsolute = false;
  private scale = 1;
  private motion = 0;
  private feed = 0;
  private sentFeed = -1;
  private spindleS = 0;
  private tool = 0;
  private readonly travel: Travel | undefined;
  private readonly dialect: Smcu4Dialect;
  private readonly stepsPerMm: number;

  constructor(opts: TranslatorOptions) {
    this.travel = opts.travel;
    this.dialect = opts.dialect;
    this.stepsPerMm = opts.stepsPerMm;
    this.origin = { ...opts.origin };
    this.pos = { ...opts.pos };
    this.machine.tool = opts.tool ?? 0;
    this.machine.spindleRpm = opts.spindleRpm ?? 0;
  }

  /** Commands that put the head into a known (up) state at the current Z. */
  prelude(): TranslateStep[] {
    this.headDown = false;
    return this.zMove(this.pos.z, true);
  }

  /** After a sync: the machine's position is authoritative and the head is up. */
  resync(pos: Vec3): void {
    this.pos = { ...pos };
    this.headDown = false;
  }

  private st(mm: number): number {
    return mmToSteps(mm, { stepsPerMm: this.stepsPerMm });
  }

  private c(command: string): TranslateStep {
    return { kind: "cmd", command: this.dialect.mode ? command.replace(/\s/g, "") : command };
  }

  translate(raw: string): TranslateStep[] {
    const line = parseGcodeLine(raw);
    if (line.system !== undefined) return this.system(raw, line.system);
    if (line.words.length === 0) return [];
    const out: TranslateStep[] = [];
    const gs = line.words.filter((w) => w.letter === "G");
    const ms = line.words.filter((w) => w.letter === "M").map((w) => w.value);
    const g = (v: number) => gs.some((w) => Math.abs(w.value - v) < 1e-6);
    const gt = (t: string) => gs.some((w) => Number(w.text) === Number(t));

    for (const w of line.words) {
      if (!"GMXYZIJKRFSTPLHN".includes(w.letter)) throw unavailable(raw, `unsupported word ${w.letter}`);
    }
    for (const w of gs) {
      const v = w.value;
      if (v >= 38 && v < 39) throw unavailable(raw, "probing (G38.x) is not available");
      if (v === 32 || v === 29 || v === 31) throw unavailable(raw, "auto-levelling (G29/G31/G32) is not available");
      if (v === 28 || v === 30) throw unavailable(raw, "G28/G30 predefined positions are not available");
      if (v === 92) throw unavailable(raw, "G92 offsets are not supported; use G10 L2/L20 P1");
      if (v === 18 || v === 19) throw unavailable(raw, "only the XY plane (G17) is supported");
      if (v === 93) throw unavailable(raw, "inverse-time feed (G93) is not supported");
      if (v >= 55 && v <= 59.3) throw unavailable(raw, "only work coordinate system G54 is supported");
    }
    if (g(20)) this.scale = 25.4;
    if (g(21)) this.scale = 1;
    if (g(90)) this.absolute = true;
    if (g(91)) this.absolute = false;
    if (gt("90.1")) this.arcAbsolute = true;
    if (gt("91.1")) this.arcAbsolute = false;

    const f = wordValue(line, "F");
    if (f !== undefined) this.feed = f * this.scale;
    const s = wordValue(line, "S");
    if (s !== undefined) this.spindleS = s;
    const t = wordValue(line, "T");
    if (t !== undefined) this.tool = t;

    for (const m of ms) out.push(...this.mcode(raw, m));

    if (g(4)) {
      const p = wordValue(line, "P") ?? 0;
      out.push({ kind: "sync", reason: "G4 dwell" }, { kind: "dwell", ms: p * 1000 });
      return out;
    }
    if (g(10)) {
      this.g10(raw, line);
      return out;
    }

    for (const m of [0, 1, 2, 3]) if (g(m)) this.motion = m;
    if (g(80)) this.motion = -1;
    const hasAxis = ["X", "Y", "Z"].some((a) => wordValue(line, a) !== undefined);
    const fullCircle = (this.motion === 2 || this.motion === 3) && line.words.some(w => "IJ".includes(w.letter));
    if (!hasAxis && !fullCircle) return out;
    if (this.motion < 0) throw unavailable(raw, "axis words without a motion mode");
    const target = this.target(line, g(53));
    if (this.travel) assertPointWithinTravel(target, this.travel);
    if (this.motion === 0 || this.motion === 1) out.push(...this.linear(target, this.motion === 0));
    else out.push(...this.arc(raw, line, target, this.motion === 2));
    return out;
  }

  private system(raw: string, sys: string): TranslateStep[] {
    const u = sys.trim().toUpperCase();
    if (u === "$H") {
      this.pos = { x: 0, y: 0, z: 0 };
      this.headDown = false;
      return [...this.dialect.home().map((c) => this.c(c)), { kind: "sync", reason: "homing" }];
    }
    if (u === "$X") return [];
    throw unavailable(raw, "system command not supported");
  }

  private mcode(raw: string, m: number): TranslateStep[] {
    const is = (v: number) => Math.abs(m - v) < 1e-6;
    if (is(3)) {
      if (!(this.spindleS > 0)) throw unavailable(raw, "M3 needs a spindle speed S > 0");
      this.machine.spindleRpm = this.spindleS;
      return this.dialect.spindle(this.spindleS).map((c) => this.c(c));
    }
    if (is(5)) {
      this.machine.spindleRpm = 0;
      return this.dialect.spindle(0).map((c) => this.c(c));
    }
    if (is(6)) {
      this.headDown = false;
      this.machine.tool = this.tool;
      this.machine.spindleRpm = 0;
      return [
        ...this.dialect.toolChange(this.tool).map((c) => this.c(c)),
        { kind: "sync", reason: "tool change" },
      ];
    }
    if (is(8) || is(801)) return [this.c(this.dialect.vacuum?.(true) ?? WR(LpkfPorts.VACUUM, 1))];
    if (is(9) || is(802)) return [this.c(this.dialect.vacuum?.(false) ?? WR(LpkfPorts.VACUUM, 0))];
    if (is(2) || is(30)) return [];
    if (is(7) || is(821) || is(822)) return [{ kind: "message", text: `ignored M${m} (no such output on LPKF)` }];
    if (is(4)) throw unavailable(raw, "counter-clockwise spindle (M4) is not supported");
    if (is(0) || is(1)) throw unavailable(raw, "program pause (M0/M1) is not supported");
    throw unavailable(raw, `M${m} is not supported`);
  }

  private g10(raw: string, line: ParsedLine): void {
    const l = wordValue(line, "L");
    const p = wordValue(line, "P") ?? 1;
    if (p !== 0 && p !== 1) throw unavailable(raw, "only G10 P1 (G54) is supported");
    for (const a of ["x", "y", "z"] as const) {
      const v = wordValue(line, a.toUpperCase());
      if (v === undefined) continue;
      if (l === 2) this.origin[a] = v * this.scale;
      else if (l === 20) this.origin[a] = this.pos[a] - v * this.scale;
      else throw unavailable(raw, `G10 L${l} is not supported`);
    }
  }

  private target(line: ParsedLine, g53: boolean): Vec3 {
    const t = { ...this.pos };
    for (const a of ["x", "y", "z"] as const) {
      const v = wordValue(line, a.toUpperCase());
      if (v === undefined) continue;
      const mm = v * this.scale;
      if (g53) t[a] = mm;
      else if (this.absolute) t[a] = mm + this.origin[a];
      else t[a] = this.pos[a] + mm;
    }
    return t;
  }

  private feedCmds(): TranslateStep[] {
    if (this.feed <= 0 || this.feed === this.sentFeed) return [];
    this.sentFeed = this.feed;
    const v = feedToUmPerS(this.feed);
    return this.dialect.mode ? [this.c(VS(v))] : [this.c(VS(v)), this.c(VZ(v, Axis.Z))];
  }

  private zMove(z: number, rapid: boolean): TranslateStep[] {
    const out: TranslateStep[] = [];
    if (this.dialect.mode) {
      // Positive depth on the wire. SR range and CM mode values are provisional.
      const depth = this.st(-z);
      if (!rapid) out.push(...this.feedCmds());
      if (this.dialect.mode === "numbered") {
        const max = this.st(LPKF_MODELS[this.dialect.model!].travel.z);
        out.push(this.c(`!SR0,${max},2`), this.c(`!ZA${depth},2`), this.c(`!CM${rapid ? 0 : 1},2`));
      } else out.push(this.c(`!ZA${depth},2`));
      out.push(this.c(`!VZ${feedToUmPerS(this.feed || 300)},2`), this.c(rapid ? PU() : PD()));
      this.headDown = !rapid;
    } else if (rapid) {
      out.push(this.c(ZP(this.st(z), Axis.Z)), this.c(PU()));
      this.headDown = false;
    } else {
      out.push(...this.feedCmds(), this.c(ZA(this.st(z), Axis.Z)));
      if (!this.headDown) out.push(this.c(PD()));
      this.headDown = true;
    }
    this.pos.z = z;
    return out;
  }

  /** Put the head into the state needed for an XY move at the current Z. */
  private headFor(rapid: boolean): TranslateStep[] {
    if (rapid && this.headDown) {
      this.headDown = false;
      return this.zMove(this.pos.z, true);
    }
    if (!rapid && !this.headDown) {
      if (this.dialect.mode) return this.zMove(this.pos.z, false);
      this.headDown = true;
      return [...this.feedCmds(), this.c(ZA(this.st(this.pos.z), Axis.Z)), this.c(PD())];
    }
    return rapid ? [] : this.feedCmds();
  }

  private linear(t: Vec3, rapid: boolean): TranslateStep[] {
    const out: TranslateStep[] = [];
    const dz = Math.abs(t.z - this.pos.z) > EPS;
    const dxy = Math.abs(t.x - this.pos.x) > EPS || Math.abs(t.y - this.pos.y) > EPS;
    const up = t.z > this.pos.z;
    if (dz && up) out.push(...this.zMove(t.z, rapid));
    if (dxy) {
      out.push(...this.headFor(rapid), this.c(PA(this.st(t.x), this.st(t.y))));
      this.pos.x = t.x;
      this.pos.y = t.y;
    }
    if (dz && !up) out.push(...this.zMove(t.z, rapid));
    return out;
  }

  private arc(raw: string, line: ParsedLine, t: Vec3, cw: boolean): TranslateStep[] {
    const sx = this.pos.x;
    const sy = this.pos.y;
    let cx: number;
    let cy: number;
    const R = wordValue(line, "R");
    if (R !== undefined) {
      const r = R * this.scale;
      const dx = t.x - sx;
      const dy = t.y - sy;
      const d = Math.hypot(dx, dy);
      const h2 = r * r - (d / 2) ** 2;
      if (d < EPS || h2 < -1e-6) throw new ToolError("invalid_args", `invalid arc radius: "${raw.trim()}"`);
      let h = Math.sqrt(Math.max(0, h2)) / d;
      if (cw) h = -h;
      if (r < 0) h = -h;
      cx = sx + dx / 2 - h * dy;
      cy = sy + dy / 2 + h * dx;
    } else {
      const i = (wordValue(line, "I") ?? 0) * this.scale;
      const j = (wordValue(line, "J") ?? 0) * this.scale;
      cx = this.arcAbsolute ? i + this.origin.x : sx + i;
      cy = this.arcAbsolute ? j + this.origin.y : sy + j;
    }
    const th0 = Math.atan2(sy - cy, sx - cx);
    const th1 = Math.atan2(t.y - cy, t.x - cx);
    let sweep = th1 - th0;
    if (cw) {
      if (sweep >= -1e-9) sweep -= 2 * Math.PI;
    } else if (sweep <= 1e-9) sweep += 2 * Math.PI;
    // Test the cardinal extrema on the actual sweep, including R and full-circle arcs.
    if (this.travel) {
      const radius = Math.hypot(sx - cx, sy - cy);
      if (radius < EPS || Math.abs(Math.hypot(t.x - cx, t.y - cy) - radius) > 0.005 + 0.001 * radius)
        throw new ToolError("invalid_args", "Invalid arc endpoints");
      const turn = 2 * Math.PI;
      for (let k = 0; k < 4; k++) {
        const angle = k * Math.PI / 2;
        const distance = (((cw ? th0 - angle : angle - th0) % turn) + turn) % turn;
        if (distance <= Math.abs(sweep) + EPS)
          assertPointWithinTravel({ x: cx + radius * Math.cos(angle), y: cy + radius * Math.sin(angle) }, this.travel);
      }
    }
    const out = [...this.headFor(false), this.c(AA(this.st(cx), this.st(cy), (sweep * 180) / Math.PI))];
    this.pos.x = t.x;
    this.pos.y = t.y;
    if (Math.abs(t.z - this.pos.z) > EPS) out.push(...this.zMove(t.z, false));
    return out;
  }
}
