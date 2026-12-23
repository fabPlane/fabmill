/**
 * The job queue. A job is uploaded whole and stored before anything moves, so once it runs it does
 * not depend on the client: fabDesk can close, sleep or lose its network and the job carries on.
 * Nothing restarts by itself after the server stops: a job that was running becomes "interrupted"
 * (the board may be half cut) and jobs that were waiting are held until someone releases them.
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { logger, ToolError, toToolError } from "@fab-mill/core";
import type { MachineStatus } from "@fab-mill/protocol";
import type { RawFile } from "@fab-mill/pipeline";
import { splitGcode } from "@fab-mill/simulator";
import { writePrivate } from "./config";
import type { Machine } from "./machine";
import { isGcodeFile, type Prepare } from "./prepare";
import { isFinished, ServerJobSchema, type JobState, type ServerJob } from "./protocol";

const KEEP_FINISHED = 100;
const MAX_WAITING = 50;

export interface JobQueueOptions {
  dir: string;
  machine: Machine;
  prepare: Prepare;
  holdJobs: boolean;
}

export class JobQueue {
  private jobs = new Map<string, ServerJob>();
  private aborts = new Map<string, AbortController>();
  private active: string | null = null;
  private preparing: Promise<void> = Promise.resolve();
  private running: Promise<void> = Promise.resolve();
  private closing = false;
  private readonly jobsDir: string;

  constructor(private readonly o: JobQueueOptions) {
    this.jobsDir = join(o.dir, "jobs");
    mkdirSync(this.jobsDir, { recursive: true, mode: 0o700 });
    this.load();
    o.machine.onStatus = (s) => this.onStatus(s);
  }

  get activeJobId(): string | null {
    return this.active;
  }

  /** Newest first. */
  list(): ServerJob[] {
    return [...this.jobs.values()].reverse();
  }

  get(id: string): ServerJob {
    const job = this.jobs.get(id);
    if (!job) throw new ToolError("not_found", `unknown job "${id}"`);
    return job;
  }

  submit(files: RawFile[], o: { name?: string; clientJobId?: string } = {}): ServerJob {
    if (this.closing) throw new ToolError("unavailable", "the server is stopping");
    if (files.length === 0) throw new ToolError("invalid_args", "no files given");
    if (o.clientJobId) {
      const same = [...this.jobs.values()].find((j) => j.clientJobId === o.clientJobId);
      if (same) return same;
    }
    if ([...this.jobs.values()].filter((j) => !isFinished(j.state)).length >= MAX_WAITING)
      throw new ToolError("precondition", `the queue is full (${MAX_WAITING} jobs)`);
    const id = `j${Date.now().toString(36)}${randomBytes(3).toString("hex")}`;
    const job: ServerJob = {
      id,
      ...(o.clientJobId ? { clientJobId: o.clientJobId } : {}),
      name: o.name?.trim().slice(0, 120) || files[0]!.name.replace(/\.[^.]+$/, "").slice(0, 120),
      source: files.some((f) => isGcodeFile(f.name)) ? "gcode" : "gerber",
      state: "preparing",
      progress: 0,
      warnings: [],
      createdAt: new Date().toISOString(),
    };
    mkdirSync(this.path(id), { mode: 0o700 });
    this.jobs.set(id, job);
    this.aborts.set(id, new AbortController());
    this.save(job);
    this.preparing = this.preparing.then(() => this.prepare(id, files, Boolean(o.name?.trim())));
    this.prune();
    return job;
  }

  release(id: string): ServerJob {
    const job = this.get(id);
    if (job.state !== "held") throw new ToolError("precondition", `job is ${job.state}, not held`);
    this.update(id, { state: "queued", note: undefined });
    this.pump();
    return this.get(id);
  }

  cancel(id: string): ServerJob {
    const job = this.get(id);
    if (isFinished(job.state)) return job;
    this.aborts.get(id)?.abort();
    // The active job is marked cancelled once the machine has actually stopped.
    if (this.active !== id) this.finish(id, "cancelled");
    else this.update(id, { note: "stopping the machine" });
    return this.get(id);
  }

  async pause(id: string): Promise<ServerJob> {
    const session = await this.activeSession(id);
    await session.driver.feedHold();
    return this.get(id);
  }

  async resume(id: string): Promise<ServerJob> {
    const session = await this.activeSession(id);
    await session.driver.resume();
    return this.get(id);
  }

  /** Stop the machine and record what was going on. */
  async close(): Promise<void> {
    this.closing = true;
    for (const a of this.aborts.values()) a.abort();
    await Promise.all([this.preparing, this.running]);
  }

  // ---------------------------------------------------------------- internals

  private async activeSession(id: string) {
    this.get(id);
    if (this.active !== id) throw new ToolError("precondition", "job is not running");
    return this.o.machine.connect();
  }

  private async prepare(id: string, files: RawFile[], named: boolean): Promise<void> {
    // A job cancelled while it waited its turn may even have been pruned by now.
    const preparing = () => this.jobs.get(id)?.state === "preparing" && !this.closing;
    if (!preparing()) return;
    const dir = this.path(id);
    try {
      const p = await this.o.prepare(dir, files, this.o.machine.spec.preset, this.aborts.get(id)!.signal);
      if (!preparing()) return;
      const facts: Partial<ServerJob> = {
        warnings: p.warnings,
        ...(p.lines !== undefined ? { lines: p.lines } : {}),
        ...(p.estimateSeconds !== undefined ? { estimateSeconds: p.estimateSeconds } : {}),
        ...(p.name && !named ? { name: p.name.slice(0, 120) } : {}),
      };
      if (!p.ok || !p.gcode) {
        this.finish(id, "failed", { ...facts, error: p.error ?? "no G-code was generated" });
        return;
      }
      writePrivate(join(dir, "program.gcode"), p.gcode);
      this.update(id, { ...facts, state: this.o.holdJobs ? "held" : "queued", ...(this.o.holdJobs ? { note: "waiting for release at the machine" } : {}) });
      this.pump();
    } catch (e) {
      if (this.jobs.has(id) && !isFinished(this.get(id).state)) this.finish(id, "failed", { error: toToolError(e).message });
    } finally {
      for (const f of ["upload.json", "prepared.json"]) rmSync(join(dir, f), { force: true });
    }
  }

  private pump(): void {
    if (this.active || this.closing) return;
    const next = [...this.jobs.values()].find((j) => j.state === "queued");
    if (!next) return;
    this.active = next.id;
    this.running = this.run(next.id).finally(() => {
      this.active = null;
      this.pump();
    });
  }

  private async run(id: string): Promise<void> {
    const signal = this.aborts.get(id)!.signal;
    this.update(id, { state: "running", startedAt: new Date().toISOString(), note: "homing" });
    try {
      const { driver } = await this.o.machine.fresh();
      if (signal.aborted) throw new ToolError("cancelled", "cancelled");
      const stopHoming = () => void driver.abort().catch(() => {});
      signal.addEventListener("abort", stopHoming, { once: true });
      await driver.home().finally(() => signal.removeEventListener("abort", stopHoming));
      if (signal.aborted) throw new ToolError("cancelled", "cancelled");
      this.update(id, { note: undefined });
      const lines = splitGcode(readFileSync(join(this.path(id), "program.gcode"), "utf8"));
      let shown = 0;
      const r = await driver.runProgram(lines, {
        signal,
        jobId: id,
        onProgress: (p) => {
          if (p.fraction - shown < 0.001 && p.fraction < 1) return;
          shown = p.fraction;
          const job = this.get(id);
          const next = { ...job, progress: Math.min(1, p.fraction) };
          this.jobs.set(id, next);
          // On disk only every 5 %: enough to say how far a job got if the power goes.
          if (Math.floor(next.progress * 20) > Math.floor(job.progress * 20)) this.save(next);
        },
      });
      if (r.cancelled) throw new ToolError("cancelled", "cancelled");
      if (!r.ok) throw new ToolError("internal", r.errors[0] || "the machine reported an error");
      this.finish(id, "completed", { progress: 1 });
    } catch (e) {
      const te = toToolError(e);
      if (this.closing) this.finish(id, "interrupted", { error: "the server was stopped while this job was running" });
      else if (signal.aborted) this.finish(id, "cancelled");
      else if (!this.o.machine.connected) this.finish(id, "interrupted", { error: `lost the connection to the machine: ${te.message}` });
      else this.finish(id, "failed", { error: te.message });
    }
  }

  private onStatus(s: MachineStatus): void {
    const job = this.active ? this.jobs.get(this.active) : undefined;
    if (!job || (job.state !== "running" && job.state !== "paused")) return;
    const waiting = s.state === "hold" || s.state === "door" || s.state === "tool";
    if (waiting && job.state === "running")
      this.update(job.id, { state: "paused", note: s.state === "tool" ? "waiting for a tool change" : s.state === "door" ? "door open" : "paused" });
    else if (!waiting && job.state === "paused") this.update(job.id, { state: "running", note: undefined });
  }

  private finish(id: string, state: JobState, patch: Partial<ServerJob> = {}): void {
    this.aborts.delete(id);
    this.update(id, { note: undefined, ...patch, state, finishedAt: new Date().toISOString() });
  }

  private update(id: string, patch: { [K in keyof ServerJob]?: ServerJob[K] | undefined }): void {
    const next = Object.fromEntries(Object.entries({ ...this.get(id), ...patch }).filter(([, v]) => v !== undefined)) as ServerJob;
    this.jobs.set(id, next);
    this.save(next);
  }

  private path(id: string): string {
    return join(this.jobsDir, id);
  }

  private save(job: ServerJob): void {
    writePrivate(join(this.path(job.id), "job.json"), JSON.stringify(job, null, 2) + "\n");
  }

  private load(): void {
    const found: ServerJob[] = [];
    for (const id of readdirSync(this.jobsDir)) {
      const file = join(this.jobsDir, id, "job.json");
      if (!existsSync(file)) continue;
      const parsed = ServerJobSchema.safeParse(JSON.parse(readFileSync(file, "utf8")));
      if (parsed.success && parsed.data.id === id) found.push(parsed.data);
      else logger.warn("server: ignoring unreadable job record", { id });
    }
    found.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    for (const job of found) {
      this.jobs.set(job.id, job);
      if (isFinished(job.state)) continue;
      this.aborts.set(job.id, new AbortController());
      if (job.state === "queued") this.update(job.id, { state: "held", note: "the server restarted; release to run" });
      else if (job.state !== "held")
        this.finish(job.id, "interrupted", {
          error: job.state === "preparing" ? "the server stopped before this job was ready; send it again" : "the server stopped while this job was running",
        });
    }
  }

  private prune(): void {
    const finished = [...this.jobs.values()].filter((j) => isFinished(j.state));
    for (const j of finished.slice(0, Math.max(0, finished.length - KEEP_FINISHED))) {
      this.jobs.delete(j.id);
      rmSync(this.path(j.id), { recursive: true, force: true });
    }
  }
}
