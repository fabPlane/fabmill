/**
 * Typed client for the fab_mill bridge (HTTP + SSE). Every response is zod-validated against the
 * shared protocol schemas; tool failures surface as BridgeError carrying the ToolError code, so
 * callers (CLI, fabDesk core) can branch on `err.code` exactly like in-process code.
 */
import { z } from "zod/v4";
import {
  HealthSchema,
  MachineEventSchema,
  MachineStatusSchema,
  SessionInfoSchema,
  ToolCallResponseSchema,
  ToolDescriptorSchema,
  ToolErrorPayloadSchema,
  JobResultSchema,
  type ConnectRequestInput,
  type Health,
  type MachineEvent,
  type MachineStatus,
  type SessionInfo,
  type ToolDescriptor,
  type ToolErrorCode,
} from "@fab-mill/protocol";
import { SseParser } from "./sse";

export const DEFAULT_BRIDGE_URL = "http://127.0.0.1:4040";

/** Job record as served by GET /jobs/:id and job_status (mirrors core's JobRecord). */
export const JobRecordSchema = z.object({
  id: z.string(),
  jobClass: z.string(),
  label: z.string(),
  phase: z.enum(["queued", "running", "completed", "failed", "cancelled"]),
  progress: z.number(),
  note: z.string().optional(),
  result: z.unknown().optional(),
  error: z.string().optional(),
  createdAt: z.number(),
  finishedAt: z.number().optional(),
});
export type JobRecord = z.infer<typeof JobRecordSchema>;

export const RunGcodeResponseSchema = z.object({
  jobId: z.string(),
  sessionId: z.string(),
  lines: z.number().int(),
  result: JobResultSchema.optional(),
});
export type RunGcodeResponse = z.infer<typeof RunGcodeResponseSchema>;

const ToolsListSchema = z.object({ tools: z.array(ToolDescriptorSchema) });
const SessionsListSchema = z.object({ sessions: z.array(SessionInfoSchema) });
const ErrorEnvelopeSchema = z.object({ ok: z.literal(false), error: ToolErrorPayloadSchema });

/** A failed bridge call: ToolError code + message (+ HTTP status when known). */
export class BridgeError extends Error {
  constructor(
    readonly code: ToolErrorCode,
    message: string,
    readonly status?: number,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "BridgeError";
  }
}

export interface ClientOptions {
  baseUrl?: string;
  token?: string;
  fetch?: typeof fetch;
}

export interface EventsOptions {
  onEvent: (event: MachineEvent, meta: { id?: string }) => void;
  signal?: AbortSignal;
  lastEventId?: number | string;
  sessionId?: string;
  types?: string[];
  /** Called for frames that fail schema validation (default: ignored). */
  onInvalid?: (raw: { event: string; data: string }, error: unknown) => void;
}

export interface FabMillClient {
  readonly baseUrl: string;
  health(): Promise<Health>;
  tools(): Promise<ToolDescriptor[]>;
  sessions(): Promise<SessionInfo[]>;
  call<T = unknown>(name: string, input?: Record<string, unknown>, schema?: z.ZodType<T>): Promise<T>;
  connect(req: ConnectRequestInput): Promise<SessionInfo>;
  status(sessionId: string): Promise<MachineStatus>;
  runGcode(
    sessionId: string,
    lines: string[] | string,
    opts?: { wait?: boolean; label?: string },
  ): Promise<RunGcodeResponse>;
  jobStatus(jobId: string): Promise<JobRecord>;
  waitForJob(jobId: string, opts?: { intervalMs?: number; signal?: AbortSignal }): Promise<JobRecord>;
  cancelJob(jobId: string): Promise<{ jobId: string; cancelled: boolean }>;
  disconnect(sessionId: string): Promise<void>;
  /** Stream machine.* events until the signal aborts or the server closes the stream. */
  events(opts: EventsOptions): Promise<void>;
}

function unavailable(baseUrl: string, err: unknown): BridgeError {
  return new BridgeError(
    "unavailable",
    `fab-mill bridge at ${baseUrl} is not reachable: ${err instanceof Error ? err.message : String(err)}`,
  );
}

function isAbort(err: unknown): boolean {
  return err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError");
}

export function createClient(opts: ClientOptions = {}): FabMillClient {
  const baseUrl = (opts.baseUrl ?? DEFAULT_BRIDGE_URL).replace(/\/+$/, "");
  const doFetch = opts.fetch ?? fetch;
  const authHeaders = (): Record<string, string> =>
    opts.token ? { authorization: `Bearer ${opts.token}` } : {};

  async function request(path: string, init: RequestInit = {}): Promise<Response> {
    try {
      return await doFetch(`${baseUrl}${path}`, {
        ...init,
        headers: { ...authHeaders(), ...(init.headers as Record<string, string> | undefined) },
      });
    } catch (err) {
      if (isAbort(err)) throw new BridgeError("cancelled", "request aborted");
      throw unavailable(baseUrl, err);
    }
  }

  async function readJson(res: Response): Promise<unknown> {
    const text = await res.text();
    try {
      return text === "" ? null : JSON.parse(text);
    } catch {
      throw new BridgeError("internal", `bridge returned non-JSON (HTTP ${res.status})`, res.status);
    }
  }

  function errorFrom(res: Response, body: unknown): BridgeError {
    const env = ErrorEnvelopeSchema.safeParse(body);
    if (env.success) {
      return new BridgeError(env.data.error.code, env.data.error.message, res.status, env.data.error.details);
    }
    const code: ToolErrorCode =
      res.status === 404 ? "not_found" : res.status === 400 ? "invalid_args" : res.status === 503 ? "unavailable" : "internal";
    return new BridgeError(code, `HTTP ${res.status} ${res.statusText}`, res.status);
  }

  async function getJson<T>(path: string, schema: z.ZodType<T>): Promise<T> {
    const res = await request(path, { headers: { accept: "application/json" } });
    const body = await readJson(res);
    if (!res.ok) throw errorFrom(res, body);
    const parsed = schema.safeParse(body);
    if (!parsed.success) {
      throw new BridgeError("internal", `unexpected response from ${path}: ${z.prettifyError(parsed.error)}`);
    }
    return parsed.data;
  }

  async function call<T = unknown>(
    name: string,
    input: Record<string, unknown> = {},
    schema?: z.ZodType<T>,
  ): Promise<T> {
    const res = await request(`/tools/${encodeURIComponent(name)}`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(input),
    });
    const body = await readJson(res);
    const env = ToolCallResponseSchema.safeParse(body);
    if (!env.success) {
      if (!res.ok) throw errorFrom(res, body);
      throw new BridgeError("internal", `malformed tool response for ${name}`, res.status);
    }
    if (!env.data.ok) {
      const e = env.data.error;
      throw new BridgeError(e.code, e.message, res.status, e.details);
    }
    if (!schema) return env.data.result as T;
    const parsed = schema.safeParse(env.data.result);
    if (!parsed.success) {
      throw new BridgeError("internal", `unexpected ${name} result: ${z.prettifyError(parsed.error)}`);
    }
    return parsed.data;
  }

  const client: FabMillClient = {
    baseUrl,
    health: () => getJson("/health", HealthSchema),
    tools: async () => (await getJson("/tools", ToolsListSchema)).tools,
    sessions: async () => (await getJson("/sessions", SessionsListSchema)).sessions,
    call,
    connect: (req) => call("machine_connect", req as Record<string, unknown>, SessionInfoSchema),
    status: (sessionId) => call("machine_status", { sessionId }, MachineStatusSchema),
    runGcode: (sessionId, lines, o = {}) =>
      call(
        "machine_run_gcode",
        {
          sessionId,
          ...(typeof lines === "string" ? { gcode: lines } : { lines }),
          ...(o.wait !== undefined ? { wait: o.wait } : {}),
          ...(o.label !== undefined ? { label: o.label } : {}),
        },
        RunGcodeResponseSchema,
      ),
    jobStatus: (jobId) => getJson(`/jobs/${encodeURIComponent(jobId)}`, JobRecordSchema),
    async waitForJob(jobId, o = {}) {
      for (;;) {
        const job = await client.jobStatus(jobId);
        if (job.phase !== "queued" && job.phase !== "running") return job;
        await new Promise<void>((resolve, reject) => {
          const t = setTimeout(resolve, o.intervalMs ?? 100);
          o.signal?.addEventListener(
            "abort",
            () => {
              clearTimeout(t);
              reject(new BridgeError("cancelled", "wait aborted"));
            },
            { once: true },
          );
        });
      }
    },
    cancelJob: (jobId) =>
      call("job_cancel", { jobId }, z.object({ jobId: z.string(), cancelled: z.boolean() })),
    async disconnect(sessionId) {
      await call("machine_disconnect", { sessionId });
    },
    async events(o) {
      const q = new URLSearchParams();
      if (o.sessionId) q.set("sessionId", o.sessionId);
      if (o.types && o.types.length > 0) q.set("types", o.types.join(","));
      const qs = q.toString();
      const headers: Record<string, string> = { accept: "text/event-stream" };
      if (o.lastEventId !== undefined) headers["last-event-id"] = String(o.lastEventId);
      let res: Response;
      try {
        res = await request(`/events${qs ? `?${qs}` : ""}`, {
          headers,
          ...(o.signal ? { signal: o.signal } : {}),
        });
      } catch (err) {
        if (o.signal?.aborted) return;
        throw err;
      }
      if (!res.ok || !res.body) throw errorFrom(res, await readJson(res).catch(() => null));
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      const parser = new SseParser();
      const onAbort = () => void reader.cancel().catch(() => {});
      o.signal?.addEventListener("abort", onAbort, { once: true });
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) return;
          for (const msg of parser.push(value)) {
            let data: unknown;
            try {
              data = JSON.parse(msg.data);
            } catch (err) {
              o.onInvalid?.(msg, err);
              continue;
            }
            const parsed = MachineEventSchema.safeParse(data);
            if (!parsed.success) {
              o.onInvalid?.(msg, parsed.error);
              continue;
            }
            o.onEvent(parsed.data, msg.id !== undefined ? { id: msg.id } : {});
          }
        }
      } catch (err) {
        if (o.signal?.aborted || isAbort(err)) return;
        throw unavailable(baseUrl, err);
      } finally {
        o.signal?.removeEventListener("abort", onAbort);
        await reader.cancel().catch(() => {});
      }
    },
  };
  return client;
}
