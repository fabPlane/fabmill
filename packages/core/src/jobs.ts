/**
 * JobRunner: long-running work (machine jobs) with an AbortController per job, per-class
 * concurrency limits and progress callbacks. Mirrors fabDesk's apps/core jobs.ts shape.
 */
import { ToolError, isStopUnconfirmed, toToolError } from "./errors";

export type JobPhase = "queued" | "running" | "completed" | "failed" | "cancelled";

export interface JobRecord<R = unknown> {
  id: string;
  jobClass: string;
  label: string;
  phase: JobPhase;
  progress: number;
  note?: string;
  result?: R;
  error?: string;
  createdAt: number;
  finishedAt?: number;
}

export interface JobContext {
  signal: AbortSignal;
  progress(fraction: number, note?: string): void;
}

export type JobListener = (job: JobRecord) => void;

interface Entry {
  record: JobRecord;
  controller: AbortController;
  run: (ctx: JobContext) => Promise<unknown>;
  resolve: (v: unknown) => void;
  reject: (e: unknown) => void;
}

export class JobRunner {
  private jobs = new Map<string, Entry>();
  private queues = new Map<string, Entry[]>();
  private running = new Map<string, number>();
  private listeners = new Set<JobListener>();
  private seq = 0;

  constructor(private readonly concurrency: Record<string, number> = { machine: 1 }) {}

  onChange(listener: JobListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Queue a job. Returns its id and a promise for the result. */
  start<R>(
    jobClass: string,
    label: string,
    run: (ctx: JobContext) => Promise<R>,
  ): { id: string; done: Promise<R> } {
    const id = `job_${Date.now().toString(36)}_${(++this.seq).toString(36)}`;
    let resolve!: (v: unknown) => void;
    let reject!: (e: unknown) => void;
    const done = new Promise<R>((res, rej) => {
      resolve = res as (v: unknown) => void;
      reject = rej;
    });
    const entry: Entry = {
      record: { id, jobClass, label, phase: "queued", progress: 0, createdAt: Date.now() },
      controller: new AbortController(),
      run,
      resolve,
      reject,
    };
    this.jobs.set(id, entry);
    const q = this.queues.get(jobClass) ?? [];
    q.push(entry);
    this.queues.set(jobClass, q);
    this.notify(entry.record);
    this.pump(jobClass);
    return { id, done };
  }

  get(id: string): JobRecord | undefined {
    return this.jobs.get(id)?.record;
  }

  list(): JobRecord[] {
    return [...this.jobs.values()].map((e) => e.record);
  }

  cancel(id: string): boolean {
    const e = this.jobs.get(id);
    if (!e) throw new ToolError("not_found", `unknown job ${id}`);
    if (e.record.phase === "queued") {
      const q = this.queues.get(e.record.jobClass) ?? [];
      this.queues.set(e.record.jobClass, q.filter((x) => x !== e));
      this.finish(e, "cancelled", undefined, "cancelled before start");
      e.reject(new ToolError("cancelled", "job cancelled"));
      return true;
    }
    if (e.record.phase !== "running") return false;
    e.controller.abort();
    return true;
  }

  private pump(jobClass: string): void {
    const limit = this.concurrency[jobClass] ?? 1;
    const q = this.queues.get(jobClass) ?? [];
    while ((this.running.get(jobClass) ?? 0) < limit && q.length > 0) {
      const e = q.shift()!;
      this.running.set(jobClass, (this.running.get(jobClass) ?? 0) + 1);
      e.record.phase = "running";
      this.notify(e.record);
      const ctx: JobContext = {
        signal: e.controller.signal,
        progress: (fraction, note) => {
          e.record.progress = Math.max(0, Math.min(1, fraction));
          if (note !== undefined) e.record.note = note;
          this.notify(e.record);
        },
      };
      e.run(ctx).then(
        (result) => {
          this.finish(e, "completed", result);
          e.resolve(result);
        },
        (err: unknown) => {
          const te = toToolError(err);
          const cancelled = !isStopUnconfirmed(te) && (e.controller.signal.aborted || te.code === "cancelled");
          this.finish(e, cancelled ? "cancelled" : "failed", undefined, te.message);
          e.reject(cancelled ? new ToolError("cancelled", te.message) : te);
        },
      );
    }
  }

  private finish(e: Entry, phase: JobPhase, result?: unknown, error?: string): void {
    const wasRunning = e.record.phase === "running";
    e.record.phase = phase;
    e.record.finishedAt = Date.now();
    if (phase === "completed") e.record.progress = 1;
    if (result !== undefined) e.record.result = result;
    if (error !== undefined) e.record.error = error;
    this.notify(e.record);
    if (wasRunning) {
      const cls = e.record.jobClass;
      this.running.set(cls, Math.max(0, (this.running.get(cls) ?? 1) - 1));
      this.pump(cls);
    }
  }

  private notify(r: JobRecord): void {
    for (const l of [...this.listeners]) l({ ...r });
  }
}
