/**
 * BridgeServices: the structural interface every tool handler depends on (fabDesk CoreServices
 * pattern). The real bridge wires SessionManager / JobRunner / EventBus into it; unit tests pass
 * small mocks instead.
 */
import type { JobContext, JobRecord, MachineDriver } from "@fab-mill/core";
import type { ConnectRequest, MachineEvent, SessionInfo } from "@fab-mill/protocol";
import type { Simulator } from "@fab-mill/simulator";

/** A live machine session owned by the bridge. */
export interface MachineSession {
  id: string;
  info: SessionInfo;
  driver: MachineDriver;
  /** Present for simulator sessions (trace / summary access). */
  simulator: Simulator | null;
  /** Bridge job currently streaming to this machine, if any. */
  activeJobId: string | null;
}

export interface SessionStore {
  connect(req: ConnectRequest): Promise<SessionInfo>;
  disconnect(sessionId: string): Promise<void>;
  list(): SessionInfo[];
  /** Throws ToolError("not_found") for unknown ids. */
  get(sessionId: string): MachineSession;
}

export interface JobStore {
  start<R>(
    jobClass: string,
    label: string,
    run: (ctx: JobContext) => Promise<R>,
  ): { id: string; done: Promise<R> };
  get(id: string): JobRecord | undefined;
  cancel(id: string): boolean;
}

export interface DriverSummary {
  id: string;
  name: string;
  description: string;
  protocols: string[];
  provisional?: boolean;
}

export interface PresetSummary {
  id: string;
  name: string;
  vendor: string;
  travel: { x: number; y: number; z: number };
  hasAtc: boolean;
  toolSlots: number;
}

export interface BridgeServices {
  sessions: SessionStore;
  jobs: JobStore;
  bus: { publish(event: MachineEvent): void };
  drivers: { list(): DriverSummary[] };
  presets: { list(): PresetSummary[] };
  /** Read a local text file (CAM inputs given as paths). */
  readFile(path: string): Promise<string>;
}
