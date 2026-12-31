/**
 * Fake driver for bridge unit tests: speaks no wire protocol, just tracks a position and streams
 * programs line by line on timers so progress / cancellation paths can be exercised.
 */
import {
  BaseDriver,
  DriverRegistry,
  sleep,
  type DriverFactory,
  type JogRequest,
  type MachineDriver,
  type RunOptions,
  type Transport,
} from "@fab-mill/core";
import type { DriverEvent, JobResult, MachineInfo, MachineStatus, OutputName, Vec3 } from "@fab-mill/protocol";
import { getPreset, presetCapabilities } from "@fab-mill/simulator";

export class FakeDriver extends BaseDriver implements MachineDriver {
  readonly id = "grbl";
  pos: Vec3 = { x: 0, y: 0, z: 0 };
  calls: string[] = [];
  /** Test hook: cancelling a program reports a stop the machine did not confirm. */
  stopUnconfirmed = false;
  lineDelayMs = 2;

  constructor(readonly transport: Transport) {
    super();
  }

  async connect(): Promise<MachineInfo> {
    this.machineInfo = {
      driver: "grbl",
      model: "Fake Mill",
      protocol: "fake",
      capabilities: presetCapabilities(getPreset("fabmill-v1")),
    };
    return this.machineInfo;
  }
  async disconnect(): Promise<void> {
    this.calls.push("disconnect");
  }
  async status(): Promise<MachineStatus> {
    return { state: "idle", mpos: { ...this.pos }, wpos: { ...this.pos }, feed: 0, spindleRpm: 0 };
  }
  async home(): Promise<void> {
    this.calls.push("home");
  }
  async unlock(): Promise<void> {
    this.calls.push("unlock");
  }
  async jog(req: JogRequest): Promise<void> {
    this.calls.push("jog");
    this.pos = { x: this.pos.x + (req.x ?? 0), y: this.pos.y + (req.y ?? 0), z: this.pos.z + (req.z ?? 0) };
  }
  async setWorkOrigin(): Promise<void> {
    this.calls.push("origin");
  }
  async toolChange(): Promise<void> {
    this.calls.push("tool");
  }
  async spindle(): Promise<void> {
    this.calls.push("spindle");
  }
  async setOutput(_n: OutputName, _on: boolean): Promise<void> {
    this.calls.push("output");
  }
  async sendCommand(line: string): Promise<string[]> {
    return [`echo ${line}`];
  }
  async runProgram(lines: string[], opts: RunOptions = {}): Promise<JobResult> {
    const t0 = Date.now();
    for (let i = 0; i < lines.length; i++) {
      if (opts.signal?.aborted) {
        return { ok: false, linesSent: i, linesTotal: lines.length, errors: [], cancelled: true, durationMs: Date.now() - t0 };
      }
      try {
        await sleep(this.lineDelayMs, opts.signal);
      } catch {
        if (this.stopUnconfirmed) {
          return { ok: false, linesSent: i, linesTotal: lines.length, errors: ["stop not confirmed"], cancelled: false, stopUnconfirmed: true, durationMs: Date.now() - t0 };
        }
        return { ok: false, linesSent: i, linesTotal: lines.length, errors: [], cancelled: true, durationMs: Date.now() - t0 };
      }
      if (lines[i] === "FAIL") {
        return { ok: false, linesSent: i + 1, linesTotal: lines.length, errors: ["error:20"], cancelled: false, durationMs: Date.now() - t0 };
      }
      opts.onProgress?.({ fraction: (i + 1) / lines.length, linesSent: i + 1, linesTotal: lines.length });
    }
    return { ok: true, linesSent: lines.length, linesTotal: lines.length, errors: [], cancelled: false, durationMs: Date.now() - t0 };
  }
  async feedHold(): Promise<void> {
    this.calls.push("hold");
  }
  async resume(): Promise<void> {
    this.calls.push("resume");
  }
  async abort(): Promise<void> {
    this.calls.push("abort");
  }
  /** Test hook: emit a driver event. */
  fire(e: DriverEvent): void {
    this.emit(e);
  }
}

export const created: FakeDriver[] = [];

export const fakeFactory: DriverFactory = {
  id: "grbl",
  name: "Fake",
  description: "test double",
  protocols: ["grbl"],
  create(transport) {
    const d = new FakeDriver(transport);
    created.push(d);
    return d;
  },
};

export function fakeRegistry(): DriverRegistry {
  return new DriverRegistry().register(fakeFactory);
}
