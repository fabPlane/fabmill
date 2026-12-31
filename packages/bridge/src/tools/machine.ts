/**
 * machine toolset: connection, status and every action that moves, energises or changes the
 * machine. Read-only tools are callable from anywhere; everything that touches hardware state is
 * localOnly + destructiveHint so paired phones / relays can never move a spindle.
 */
import { z } from "zod/v4";
import { defineTool, ToolError, isStopUnconfirmed, toToolError, type JobRecord, type RunProgress } from "@fab-mill/core";
import {
  ConnectRequestSchema,
  OutputNameSchema,
  type JobResult,
  type MachineStatus,
} from "@fab-mill/protocol";
import type { BridgeServices } from "../services";

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: false } as const;
const DESTRUCTIVE = { readOnlyHint: false, destructiveHint: true, openWorldHint: false } as const;

const sessionId = z.string().min(1).describe("Session id returned by machine_connect");

/** Publish a fresh status snapshot so SSE subscribers see what the caller saw. */
async function readStatus(services: BridgeServices, id: string): Promise<MachineStatus> {
  const s = services.sessions.get(id);
  const status = await s.driver.status();
  try {
    services.bus.publish({ type: "machine.status", sessionId: id, status });
  } catch {
    /* status shape problems must not break the read */
  }
  return status;
}

function isActive(job: JobRecord | undefined): boolean {
  return job !== undefined && (job.phase === "queued" || job.phase === "running");
}

export const machineListDrivers = defineTool({
  name: "machine_list_drivers",
  toolset: "machine",
  description: "List the machine drivers this bridge can connect with.",
  inputSchema: {},
  annotations: READ_ONLY,
  localOnly: false,
  handler: (_input, services: BridgeServices) => ({ drivers: services.drivers.list() }),
});

export const machineListPresets = defineTool({
  name: "machine_list_presets",
  toolset: "machine",
  description: "List the simulator machine presets (usable with transport kind 'simulator').",
  inputSchema: {},
  annotations: READ_ONLY,
  localOnly: false,
  handler: (_input, services: BridgeServices) => ({ presets: services.presets.list() }),
});

export const machineListSessions = defineTool({
  name: "machine_list_sessions",
  toolset: "machine",
  description: "List open machine sessions.",
  inputSchema: {},
  annotations: READ_ONLY,
  localOnly: false,
  handler: (_input, services: BridgeServices) => ({ sessions: services.sessions.list() }),
});

export const machineStatus = defineTool({
  name: "machine_status",
  toolset: "machine",
  description: "Read the live status (state, machine/work position, feed, spindle) of a session.",
  inputSchema: { sessionId },
  annotations: READ_ONLY,
  localOnly: false,
  handler: (input, services: BridgeServices) => readStatus(services, input.sessionId),
});

export const machineInfo = defineTool({
  name: "machine_info",
  toolset: "machine",
  description: "Machine identity, firmware, protocol and capabilities for a session.",
  inputSchema: { sessionId },
  annotations: READ_ONLY,
  localOnly: false,
  handler: (input, services: BridgeServices) => {
    const s = services.sessions.get(input.sessionId);
    const info = s.driver.info;
    if (!info) throw new ToolError("precondition", `session ${input.sessionId} has no machine info yet`);
    return { session: s.info, machine: info, activeJobId: s.activeJobId };
  },
});

export const jobStatus = defineTool({
  name: "job_status",
  toolset: "machine",
  description: "Phase, progress and result of a bridge job (e.g. from machine_run_gcode).",
  inputSchema: { jobId: z.string().min(1) },
  annotations: READ_ONLY,
  localOnly: false,
  handler: (input, services: BridgeServices) => {
    const job = services.jobs.get(input.jobId);
    if (!job) throw new ToolError("not_found", `unknown job "${input.jobId}"`);
    return job;
  },
});

export const machineConnect = defineTool({
  name: "machine_connect",
  toolset: "machine",
  description:
    "Connect a machine: driver grbl|carvera|lpkf over a simulator preset, TCP or serial. Real hardware (tcp/serial) requires allowHardware: true; lpkf is simulator-only.",
  inputSchema: ConnectRequestSchema.shape,
  annotations: DESTRUCTIVE,
  localOnly: true,
  handler: (input, services: BridgeServices) => services.sessions.connect(input),
});

export const machineDisconnect = defineTool({
  name: "machine_disconnect",
  toolset: "machine",
  description: "Disconnect a machine session (any running job is aborted first).",
  inputSchema: { sessionId },
  annotations: DESTRUCTIVE,
  localOnly: true,
  handler: async (input, services: BridgeServices) => {
    const s = services.sessions.get(input.sessionId);
    if (s.activeJobId) {
      const job = services.jobs.get(s.activeJobId);
      if (isActive(job)) services.jobs.cancel(s.activeJobId);
    }
    await services.sessions.disconnect(input.sessionId);
    return { ok: true, sessionId: input.sessionId };
  },
});

function simpleAction(
  name: string,
  description: string,
  act: (s: ReturnType<BridgeServices["sessions"]["get"]>) => Promise<unknown>,
) {
  return defineTool({
    name,
    toolset: "machine",
    description,
    inputSchema: { sessionId },
    annotations: DESTRUCTIVE,
    localOnly: true,
    handler: async (input, services: BridgeServices) => {
      const s = services.sessions.get(input.sessionId);
      await act(s);
      return { ok: true };
    },
  });
}

function assertNoActiveJob(services: BridgeServices, id: string): void {
  const s = services.sessions.get(id);
  if (s.activeJobId && isActive(services.jobs.get(s.activeJobId))) {
    throw new ToolError("precondition", `session ${id} is running job ${s.activeJobId}`);
  }
}

export const machineHome = defineTool({
  name: "machine_home",
  toolset: "machine",
  description: "Run the homing cycle (all axes move to their limit switches).",
  inputSchema: { sessionId },
  annotations: DESTRUCTIVE,
  localOnly: true,
  handler: async (input, services: BridgeServices) => {
    assertNoActiveJob(services, input.sessionId);
    await services.sessions.get(input.sessionId).driver.home();
    return { ok: true, status: await readStatus(services, input.sessionId) };
  },
});

export const machineUnlock = simpleAction(
  "machine_unlock",
  "Clear an alarm lock without homing ($X / equivalent).",
  (s) => s.driver.unlock(),
);

export const machineJog = defineTool({
  name: "machine_jog",
  toolset: "machine",
  description: "Jog the machine (relative by default, or absolute machine coordinates) at a feed in mm/min.",
  inputSchema: {
    sessionId,
    x: z.number().optional(),
    y: z.number().optional(),
    z: z.number().optional(),
    feed: z.number().positive().default(600),
    mode: z.enum(["relative", "absolute"]).default("relative"),
  },
  annotations: DESTRUCTIVE,
  localOnly: true,
  handler: async (input, services: BridgeServices) => {
    assertNoActiveJob(services, input.sessionId);
    if (input.x === undefined && input.y === undefined && input.z === undefined) {
      throw new ToolError("invalid_args", "jog needs at least one of x, y, z");
    }
    await services.sessions.get(input.sessionId).driver.jog({
      feed: input.feed,
      mode: input.mode,
      ...(input.x !== undefined ? { x: input.x } : {}),
      ...(input.y !== undefined ? { y: input.y } : {}),
      ...(input.z !== undefined ? { z: input.z } : {}),
    });
    return { ok: true };
  },
});

export const machineSetWorkOrigin = defineTool({
  name: "machine_set_work_origin",
  toolset: "machine",
  description: "Set the current position as the given work coordinates (default 0) on the listed axes.",
  inputSchema: {
    sessionId,
    x: z.number().optional(),
    y: z.number().optional(),
    z: z.number().optional(),
  },
  annotations: DESTRUCTIVE,
  localOnly: true,
  handler: async (input, services: BridgeServices) => {
    assertNoActiveJob(services, input.sessionId);
    const axes = {
      ...(input.x !== undefined ? { x: input.x } : {}),
      ...(input.y !== undefined ? { y: input.y } : {}),
      ...(input.z !== undefined ? { z: input.z } : {}),
    };
    if (Object.keys(axes).length === 0) throw new ToolError("invalid_args", "give at least one axis");
    await services.sessions.get(input.sessionId).driver.setWorkOrigin(axes);
    return { ok: true };
  },
});

export const machineToolChange = defineTool({
  name: "machine_tool_change",
  toolset: "machine",
  description: "Change to tool number N (ATC or manual, depending on the machine).",
  inputSchema: { sessionId, tool: z.number().int().nonnegative() },
  annotations: DESTRUCTIVE,
  localOnly: true,
  handler: async (input, services: BridgeServices) => {
    assertNoActiveJob(services, input.sessionId);
    await services.sessions.get(input.sessionId).driver.toolChange(input.tool);
    return { ok: true };
  },
});

export const machineSpindle = defineTool({
  name: "machine_spindle",
  toolset: "machine",
  description: "Start the spindle at rpm (0 = stop).",
  inputSchema: { sessionId, rpm: z.number().nonnegative() },
  annotations: DESTRUCTIVE,
  localOnly: true,
  handler: async (input, services: BridgeServices) => {
    await services.sessions.get(input.sessionId).driver.spindle(input.rpm);
    return { ok: true };
  },
});

export const machineSetOutput = defineTool({
  name: "machine_set_output",
  toolset: "machine",
  description: "Switch an auxiliary output (vacuum, air, light) on or off.",
  inputSchema: { sessionId, output: OutputNameSchema, on: z.boolean() },
  annotations: DESTRUCTIVE,
  localOnly: true,
  handler: async (input, services: BridgeServices) => {
    await services.sessions.get(input.sessionId).driver.setOutput(input.output, input.on);
    return { ok: true };
  },
});

export const machineSendCommand = defineTool({
  name: "machine_send_command",
  toolset: "machine",
  description: "Send one raw command line to the machine; returns the reply lines.",
  inputSchema: { sessionId, line: z.string().min(1) },
  annotations: DESTRUCTIVE,
  localOnly: true,
  handler: async (input, services: BridgeServices) => {
    if (/[\r\n]/.test(input.line)) throw new ToolError("invalid_args", "send one line at a time");
    const reply = await services.sessions.get(input.sessionId).driver.sendCommand(input.line);
    return { reply };
  },
});

export const machineRunGcode = defineTool({
  name: "machine_run_gcode",
  toolset: "machine",
  description:
    "Stream a G-code program to the machine as a bridge job (class 'machine'). Progress arrives as machine.progress / machine.job events; poll job_status or pass wait: true.",
  inputSchema: {
    sessionId,
    lines: z.array(z.string()).optional().describe("Program lines"),
    gcode: z.string().optional().describe("Program text (alternative to lines)"),
    label: z.string().optional(),
    wait: z.boolean().default(false).describe("Resolve only when the job finishes"),
  },
  annotations: DESTRUCTIVE,
  localOnly: true,
  longRunning: true,
  handler: async (input, services: BridgeServices) => {
    const lines = (input.lines ?? input.gcode?.split(/\r?\n/) ?? [])
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    if (lines.length === 0) throw new ToolError("invalid_args", "give G-code via lines or gcode");
    const session = services.sessions.get(input.sessionId);
    assertNoActiveJob(services, input.sessionId);
    const sid = session.id;
    const publish = (e: Parameters<BridgeServices["bus"]["publish"]>[0]) => {
      try {
        services.bus.publish(e);
      } catch {
        /* never fail a job because of an event */
      }
    };
    const ref = { id: "" };
    const { id, done } = services.jobs.start<JobResult>(
      "machine",
      input.label ?? `gcode (${lines.length} lines) on ${sid}`,
      async (ctx) => {
        await Promise.resolve(); // let start() return so the job id is known
        const jobId = ref.id;
        publish({ type: "machine.job", sessionId: sid, jobId, phase: "started" });
        try {
          const result = await session.driver.runProgram(lines, {
            signal: ctx.signal,
            jobId,
            onProgress: (p: RunProgress) => {
              ctx.progress(p.fraction, p.note);
              publish({
                type: "machine.progress",
                sessionId: sid,
                jobId,
                fraction: Math.max(0, Math.min(1, p.fraction)),
                ...(p.note !== undefined ? { note: p.note } : {}),
              });
            },
          });
          if (result.stopUnconfirmed) {
            throw new ToolError("unavailable", `job failed: ${result.errors.join("; ")}`, result);
          }
          if (result.cancelled || ctx.signal.aborted) {
            throw new ToolError("cancelled", "job cancelled", result);
          }
          if (!result.ok) {
            throw new ToolError(
              "internal",
              `job failed: ${result.errors.join("; ") || "machine reported an error"}`,
              result,
            );
          }
          publish({ type: "machine.job", sessionId: sid, jobId, phase: "completed" });
          return result;
        } catch (err) {
          const te = toToolError(err);
          const phase = !isStopUnconfirmed(te) && (te.code === "cancelled" || ctx.signal.aborted) ? "cancelled" : "failed";
          publish({ type: "machine.job", sessionId: sid, jobId, phase, error: te.message });
          throw te;
        } finally {
          if (session.activeJobId === jobId) session.activeJobId = null;
        }
      },
    );
    ref.id = id;
    session.activeJobId = id;
    done.catch(() => {}); // outcome is reported through job_status / events
    if (input.wait) {
      const result = await done;
      return { jobId: id, sessionId: sid, lines: lines.length, result };
    }
    return { jobId: id, sessionId: sid, lines: lines.length };
  },
});

export const machineFeedHold = simpleAction(
  "machine_feed_hold",
  "Feed hold: decelerate and pause motion (resume with machine_resume).",
  (s) => s.driver.feedHold(),
);

export const machineResume = simpleAction(
  "machine_resume",
  "Resume after a feed hold.",
  (s) => s.driver.resume(),
);

export const machineAbort = defineTool({
  name: "machine_abort",
  toolset: "machine",
  description: "Stop motion immediately (soft reset) and cancel the running job.",
  inputSchema: { sessionId },
  annotations: DESTRUCTIVE,
  localOnly: true,
  handler: async (input, services: BridgeServices) => {
    const s = services.sessions.get(input.sessionId);
    const jobId = s.activeJobId;
    if (jobId && isActive(services.jobs.get(jobId))) services.jobs.cancel(jobId);
    await s.driver.abort();
    return { ok: true, cancelledJobId: jobId };
  },
});

export const jobCancel = defineTool({
  name: "job_cancel",
  toolset: "machine",
  description: "Cancel a queued or running bridge job (the driver stops streaming and aborts).",
  inputSchema: { jobId: z.string().min(1) },
  annotations: DESTRUCTIVE,
  localOnly: true,
  handler: (input, services: BridgeServices) => {
    const cancelled = services.jobs.cancel(input.jobId);
    return { jobId: input.jobId, cancelled };
  },
});
