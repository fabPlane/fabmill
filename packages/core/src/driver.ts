/**
 * MachineDriver: the plug-in contract. A driver turns high-level machine actions into a vendor
 * wire protocol over a Transport. Everything above (bridge, CLI, fabDesk) only talks to this.
 */
import type {
  Capabilities,
  DriverEvent,
  Job,
  JobResult,
  MachineInfo,
  MachineStatus,
  OutputName,
  Vec3,
} from "@fab-mill/protocol";
import { ToolError } from "./errors";
import { jobToGcode } from "./job-gcode";
import type { Transport } from "./transport";

export interface RunProgress {
  fraction: number;
  linesSent: number;
  linesTotal: number;
  note?: string;
}

export interface RunOptions {
  signal?: AbortSignal;
  onProgress?: (p: RunProgress) => void;
  jobId?: string;
  /** Skip the pre-flight soft-limit check (never set by the bridge). */
  skipLimitCheck?: boolean;
}

export interface JogRequest {
  x?: number;
  y?: number;
  z?: number;
  feed: number;
  /** Relative jog (default) or absolute machine coordinates. */
  mode?: "relative" | "absolute";
}

export interface MachineDriver {
  readonly id: string;
  readonly transport: Transport;
  /** Known after connect(). */
  readonly info: MachineInfo | null;
  connect(opts?: { signal?: AbortSignal }): Promise<MachineInfo>;
  disconnect(): Promise<void>;
  capabilities(): Capabilities;
  status(): Promise<MachineStatus>;
  home(): Promise<void>;
  unlock(): Promise<void>;
  jog(req: JogRequest): Promise<void>;
  /** Set the current position to the given work-coordinate values (G10 L20 P1 semantics). */
  setWorkOrigin(axes: Partial<Vec3>): Promise<void>;
  toolChange(tool: number): Promise<void>;
  /** rpm 0 = spindle off. */
  spindle(rpm: number): Promise<void>;
  setOutput(name: OutputName, on: boolean): Promise<void>;
  /** Send one raw command line; resolves with the reply lines (without the final "ok"). */
  sendCommand(line: string): Promise<string[]>;
  runProgram(lines: string[], opts?: RunOptions): Promise<JobResult>;
  runJob(job: Job, opts?: RunOptions): Promise<JobResult>;
  feedHold(): Promise<void>;
  resume(): Promise<void>;
  /** Stop motion immediately and flush (soft reset). */
  abort(): Promise<void>;
  onEvent(listener: (e: DriverEvent) => void): () => void;
}

/** Shared plumbing: events, info caching, runJob via jobToGcode. */
export abstract class BaseDriver implements Partial<MachineDriver> {
  abstract readonly id: string;
  protected listeners = new Set<(e: DriverEvent) => void>();
  protected machineInfo: MachineInfo | null = null;

  get info(): MachineInfo | null {
    return this.machineInfo;
  }

  capabilities(): Capabilities {
    if (!this.machineInfo) throw new ToolError("precondition", `${this.id}: not connected`);
    return this.machineInfo.capabilities;
  }

  onEvent(listener: (e: DriverEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  protected emit(e: DriverEvent): void {
    for (const l of [...this.listeners]) l(e);
  }

  abstract runProgram(lines: string[], opts?: RunOptions): Promise<JobResult>;

  runJob(job: Job, opts?: RunOptions): Promise<JobResult> {
    return this.runProgram(jobToGcode(job, { dialect: this.gcodeDialect() }), opts);
  }

  protected gcodeDialect(): "grbl" | "carvera" {
    return "grbl";
  }
}

/** Throw a ToolError("cancelled") if the signal is aborted. */
export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new ToolError("cancelled", "job aborted");
}

/** Promise that resolves after ms, rejecting early with "cancelled" on abort. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new ToolError("cancelled", "aborted"));
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new ToolError("cancelled", "aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
