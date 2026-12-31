/**
 * SessionManager: owns every machine connection the bridge has open. It builds the transport
 * (simulator / TCP / serial, refusing hardware without explicit opt-in), instantiates the driver
 * from the registry, and forwards driver events onto the EventBus as session-stamped machine.*
 * events. Simulator sessions keep their Simulator so the trace can be rendered later.
 */
import {
  assertHardwareAllowed,
  logger,
  ToolError,
  toToolError,
  type DriverRegistry,
  type MachineDriver,
  type Transport,
} from "@fab-mill/core";
import type { ConnectRequest, DriverEvent, MachineEvent, SessionInfo } from "@fab-mill/protocol";
import { assertLpkfSimulatorOnly, provisionalSmcu2Dialect } from "@fab-mill/driver-lpkf";
import { createSimulator, getPreset, type Simulator, type SimProtocol } from "@fab-mill/simulator";
import { createSerialTransport, createTcpTransport } from "@fab-mill/transport-serial";
import type { MachineSession, SessionStore } from "./services";

/** Default simulator wire protocol for each driver. */
export const DEFAULT_SIM_PROTOCOL: Record<ConnectRequest["driver"], SimProtocol> = {
  grbl: "grblhal",
  carvera: "makera",
  lpkf: "lpkf",
};

export interface BuiltTransport {
  transport: Transport;
  simulator: Simulator | null;
  label: string;
}

/** Injectable transport construction (tests replace it to avoid touching real ports). */
export type TransportFactory = (req: ConnectRequest) => BuiltTransport;

export const defaultTransportFactory: TransportFactory = (req) => {
  const t = req.transport;
  switch (t.kind) {
    case "simulator": {
      try {
        getPreset(t.preset);
      } catch (err) {
        throw new ToolError("not_found", err instanceof Error ? err.message : String(err));
      }
      const simulator = createSimulator({ preset: t.preset });
      const protocol: SimProtocol = t.protocol ?? DEFAULT_SIM_PROTOCOL[req.driver];
      const { transport } = simulator.connect(protocol);
      return { transport, simulator, label: `simulator:${t.preset}/${protocol}` };
    }
    case "tcp":
      return {
        transport: createTcpTransport({ host: t.host, port: t.port }),
        simulator: null,
        label: `tcp:${t.host}:${t.port}`,
      };
    case "serial":
      return {
        transport: createSerialTransport({
          path: t.path,
          baudRate: t.baudRate,
          ...(req.driver === "carvera" ? { dtrResetOnOpen: true } : {}),
        }),
        simulator: null,
        label: `serial:${t.path}@${t.baudRate}`,
      };
  }
};

export interface SessionManagerOptions {
  registry: DriverRegistry;
  publish: (event: MachineEvent) => void;
  transportFactory?: TransportFactory;
  connectTimeoutMs?: number;
}

interface Entry extends MachineSession {
  transport: Transport;
  cleanup: Array<() => void>;
}

let seq = 0;

/** Map a driver event onto the bus, stamping the session id. */
export function driverEventToMachineEvent(sessionId: string, e: DriverEvent): MachineEvent {
  switch (e.type) {
    case "status":
      return { type: "machine.status", sessionId, status: e.status };
    case "alarm":
      return { type: "machine.alarm", sessionId, code: e.code, message: e.message };
    case "message":
      return { type: "machine.message", sessionId, level: e.level, text: e.text };
    case "progress":
      return {
        type: "machine.progress",
        sessionId,
        jobId: e.jobId,
        fraction: e.fraction,
        ...(e.note !== undefined ? { note: e.note } : {}),
      };
  }
}

export class SessionManager implements SessionStore {
  private sessions = new Map<string, Entry>();
  private readonly transportFactory: TransportFactory;

  constructor(private readonly opts: SessionManagerOptions) {
    this.transportFactory = opts.transportFactory ?? defaultTransportFactory;
  }

  get size(): number {
    return this.sessions.size;
  }

  async connect(req: ConnectRequest): Promise<SessionInfo> {
    const factory = this.opts.registry.get(req.driver);
    const built = this.transportFactory(req);
    const { transport, simulator } = built;
    const sessionId = `ms_${Date.now().toString(36)}_${(++seq).toString(36)}`;
    let driver: MachineDriver | null = null;
    const cleanup: Array<() => void> = [];
    try {
      assertHardwareAllowed(transport, req.allowHardware);
      if (req.driver === "lpkf") assertLpkfSimulatorOnly(transport); // before the port is opened
      await transport.open();
      const presetModel = req.driver === "lpkf" && req.transport.kind === "simulator"
        ? simulator?.machine.preset.lpkfModel : undefined;
      if (req.model && presetModel && req.model !== presetModel)
        throw new ToolError("invalid_args", "Model and simulator preset disagree");
      const model = req.model ?? presetModel;
      if (req.driver === "lpkf" && req.transport.kind !== "simulator" && !model)
        throw new ToolError("invalid_args", "LPKF hardware requires model S62|S63|S64|S103|S104");
      driver = factory.create(transport, model ? {
        model,
        ...(model === "S62" ? { dialect: provisionalSmcu2Dialect } : {}),
      } : {});
      const entryRef: { entry: Entry | null } = { entry: null };
      cleanup.push(
        driver.onEvent((e) => {
          // Bridge-run jobs publish their own progress; avoid double events.
          if (e.type === "progress" && entryRef.entry?.activeJobId === e.jobId) return;
          this.safePublish(driverEventToMachineEvent(sessionId, e));
        }),
      );
      const timeoutMs = this.opts.connectTimeoutMs ?? 15000;
      const signal = AbortSignal.timeout(timeoutMs);
      const info = await driver.connect({ signal });
      const sessionInfo: SessionInfo = {
        sessionId,
        driver: req.driver,
        transport: built.label,
        model: info.model,
        connectedAt: new Date().toISOString(),
      };
      const entry: Entry = {
        id: sessionId,
        info: sessionInfo,
        driver,
        simulator,
        activeJobId: null,
        transport,
        cleanup,
      };
      entryRef.entry = entry;
      cleanup.push(
        transport.onClose(() => {
          if (this.sessions.get(sessionId) === entry) {
            logger.warn("bridge: transport closed", { sessionId });
            this.sessions.delete(sessionId);
            this.teardown(entry);
            this.safePublish({ type: "machine.disconnected", sessionId });
          }
        }),
      );
      this.sessions.set(sessionId, entry);
      this.safePublish({ type: "machine.connected", sessionId, driver: req.driver });
      logger.info("bridge: connected", sessionInfo);
      return sessionInfo;
    } catch (err) {
      for (const c of cleanup) c();
      if (driver) await driver.disconnect().catch(() => {});
      await transport.close().catch(() => {});
      simulator?.stop();
      const te = toToolError(err);
      if (te.code === "cancelled") {
        throw new ToolError("unavailable", `driver "${req.driver}" did not answer: ${te.message}`);
      }
      throw te;
    }
  }

  get(sessionId: string): MachineSession {
    const s = this.sessions.get(sessionId);
    if (!s) throw new ToolError("not_found", `unknown session "${sessionId}"`);
    return s;
  }

  list(): SessionInfo[] {
    return [...this.sessions.values()].map((s) => s.info);
  }

  async disconnect(sessionId: string): Promise<void> {
    const s = this.sessions.get(sessionId);
    if (!s) throw new ToolError("not_found", `unknown session "${sessionId}"`);
    this.sessions.delete(sessionId);
    try {
      await s.driver.disconnect();
    } catch (err) {
      logger.warn("bridge: driver disconnect failed", { sessionId, error: String(err) });
    }
    await s.transport.close().catch(() => {});
    this.teardown(s);
    this.safePublish({ type: "machine.disconnected", sessionId });
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.sessions.keys()].map((id) => this.disconnect(id)));
  }

  private teardown(s: Entry): void {
    for (const c of s.cleanup) c();
    s.cleanup = [];
    s.simulator?.stop();
  }

  private safePublish(e: MachineEvent): void {
    try {
      this.opts.publish(e);
    } catch (err) {
      logger.warn("bridge: dropped invalid event", { type: e.type, error: String(err) });
    }
  }
}
