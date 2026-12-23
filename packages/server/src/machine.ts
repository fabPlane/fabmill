/**
 * The one machine this server owns. It is chosen where the server runs, never by a network client.
 * Only the simulator is supported: a real mill also needs homing, work zero and tool setup at the
 * machine, which the job server does not offer yet.
 */
import { SessionManager, createDefaultRegistry, DEFAULT_SIM_PROTOCOL, type MachineSession } from "@fab-mill/bridge";
import { ToolError } from "@fab-mill/core";
import type { MachineStatus } from "@fab-mill/protocol";
import { createSimulator, getPreset } from "@fab-mill/simulator";

export interface MachineSpec {
  preset: string;
  /** Simulated seconds per real second. */
  speed: number;
}

export function parseMachine(raw: string, speed: number): MachineSpec {
  const [kind, preset = "fabmill-v1"] = raw.split(":");
  if (kind !== "simulator")
    throw new Error(`--machine ${raw}: the job server only drives the simulator for now (simulator:<preset>)`);
  getPreset(preset); // throws for unknown presets
  if (!(speed > 0)) throw new Error("--sim-speed must be a positive number");
  return { preset, speed };
}

export class Machine {
  private session: MachineSession | null = null;
  private last: MachineStatus | null = null;
  readonly label: string;
  onStatus: (s: MachineStatus) => void = () => {};
  private readonly sessions: SessionManager;

  constructor(readonly spec: MachineSpec) {
    this.label = `${getPreset(spec.preset).name.split(" (")[0]} (simulated)`;
    this.sessions = new SessionManager({
      registry: createDefaultRegistry(),
      publish: (e) => {
        if (e.type === "machine.status") {
          this.last = e.status;
          this.onStatus(e.status);
        } else if (e.type === "machine.disconnected") {
          this.session = null;
          this.last = null;
        }
      },
      transportFactory: (req) => {
        if (req.transport.kind !== "simulator") throw new ToolError("precondition", "simulator only");
        const simulator = createSimulator({ preset: spec.preset, timeScale: spec.speed, maxStepMs: Math.max(200, spec.speed * 100) });
        const { transport } = simulator.connect(DEFAULT_SIM_PROTOCOL[req.driver]);
        return { transport, simulator, label: this.label };
      },
    });
  }

  get status(): MachineStatus | null {
    return this.last;
  }

  get connected(): boolean {
    return this.session !== null;
  }

  async connect(): Promise<MachineSession> {
    if (this.session) return this.session;
    const info = await this.sessions.connect({
      driver: this.spec.preset.startsWith("carvera") ? "carvera" : "grbl",
      transport: { kind: "simulator", preset: this.spec.preset },
      allowHardware: false,
    });
    this.session = this.sessions.get(info.sessionId);
    return this.session;
  }

  /**
   * A machine in the state the pre-flight simulation starts from. Units, work offsets and tool
   * lengths left by one job must not change what the next one does.
   */
  async fresh(): Promise<MachineSession> {
    await this.close();
    return this.connect();
  }

  async close(): Promise<void> {
    await this.sessions.closeAll();
  }
}
