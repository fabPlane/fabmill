/**
 * SimulatorHost: drives a VirtualMachine's clock from the event loop. With timeScale = Infinity
 * (default) each macrotask advances up to `maxStepMs` of virtual time, so a 30-minute job runs in
 * milliseconds while protocol replies and status polls still interleave like on a real link.
 */
import type { VirtualMachine } from "./machine";

export interface HostOptions {
  /** Virtual ms per real ms; Infinity = as fast as possible. */
  timeScale?: number;
  /** Max virtual ms advanced per macrotask. */
  maxStepMs?: number;
}

export class SimulatorHost {
  private running = false;
  private stopped = false;
  private last = 0;
  readonly timeScale: number;
  readonly maxStepMs: number;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    readonly machine: VirtualMachine,
    opts: HostOptions = {},
  ) {
    this.timeScale = opts.timeScale ?? Infinity;
    this.maxStepMs = opts.maxStepMs ?? 200;
  }

  /** Make sure the clock is running (called after every inbound command). */
  kick(): void {
    if (this.running || this.stopped) return;
    this.running = true;
    this.last = performance.now();
    this.schedule();
  }

  private schedule(): void {
    const finite = Number.isFinite(this.timeScale);
    this.timer = setTimeout(() => this.loop(), finite ? 2 : 0);
  }

  private loop(): void {
    this.timer = null;
    if (this.stopped) return;
    const now = performance.now();
    const real = now - this.last;
    this.last = now;
    const virtual = Number.isFinite(this.timeScale)
      ? Math.min(this.maxStepMs, real * this.timeScale)
      : this.maxStepMs;
    const m = this.machine;
    const step = m.tickMs;
    let left = virtual;
    while (left > 1e-9 && m.busy()) {
      m.advance(Math.min(step, left));
      left -= step;
    }
    if (!m.busy()) {
      this.running = false;
      return;
    }
    this.schedule();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.running = false;
  }
}
