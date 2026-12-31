/**
 * Simulator assembly: one VirtualMachine + clock host, and protocol sessions attached to links
 * (in-memory VirtualTransport pairs, TCP sockets, stdin). This is the entry point drivers' tests
 * and the bridge use.
 */
import { createVirtualPair, type VirtualEndpoint } from "@fab-mill/core";
import { SimulatorHost } from "./host";
import { VirtualMachine, type MachineOptions } from "./machine";
import { getPreset, type Preset } from "./presets";
import { CarveraSession } from "./protocols/carvera";
import { GrblSession, type GrblFlavor } from "./protocols/grbl";
import { LpkfSession } from "./protocols/lpkf";
import type { ByteSink, ProtocolSession } from "./protocols/session";

export type SimProtocol = "grbl" | "grblhal" | "text" | "makera" | "lpkf" | "lpkf-smcu2" | "lpkf-smcu4";
export const SIM_PROTOCOLS: SimProtocol[] = ["grbl", "grblhal", "text", "makera", "lpkf", "lpkf-smcu2", "lpkf-smcu4"];

export interface SimulatorOptions extends MachineOptions {
  preset?: string | Preset;
  heartbeatMs?: number;
  timeScale?: number;
  maxStepMs?: number;
  /** Makera mode: drop frames with a bad CRC (default true). */
  strictCrc?: boolean;
}

export class Simulator {
  readonly machine: VirtualMachine;
  readonly host: SimulatorHost;
  readonly sessions = new Set<ProtocolSession>();

  constructor(readonly options: SimulatorOptions = {}) {
    const preset =
      typeof options.preset === "object" ? options.preset : getPreset(options.preset ?? "fabmill-v1");
    this.machine = new VirtualMachine(preset, options);
    this.host = new SimulatorHost(this.machine, {
      ...(options.timeScale !== undefined ? { timeScale: options.timeScale } : {}),
      ...(options.maxStepMs !== undefined ? { maxStepMs: options.maxStepMs } : {}),
    });
  }

  /** Create a protocol session writing to `send`. Call session.receive() with inbound bytes. */
  createSession(protocol: SimProtocol, send: ByteSink): ProtocolSession {
    let s: ProtocolSession;
    switch (protocol) {
      case "grbl":
      case "grblhal":
        s = new GrblSession(this.machine, this.host, send, protocol as GrblFlavor);
        break;
      case "text":
        s = new CarveraSession(this.machine, this.host, send, "text");
        break;
      case "makera":
        s = new CarveraSession(this.machine, this.host, send, "makera", {
          strictCrc: this.options.strictCrc ?? true,
        });
        break;
      case "lpkf":
      case "lpkf-smcu4":
      case "lpkf-smcu2":
        if (protocol !== "lpkf" && (protocol === "lpkf-smcu2") !== (this.machine.preset.lpkfModel === "S62"))
          throw new Error("LPKF protocol and preset mismatch");
        s = new LpkfSession(this.machine, this.host, send, this.options.heartbeatMs);
        break;
    }
    this.sessions.add(s);
    return s;
  }

  /** Attach a session to the machine side of a virtual pair. */
  attach(endpoint: VirtualEndpoint, protocol: SimProtocol): ProtocolSession {
    const session = this.createSession(protocol, (d) => {
      if (endpoint.isOpen) void endpoint.write(d);
    });
    const off = endpoint.onData((chunk) => session.receive(chunk));
    endpoint.onClose(() => {
      off();
      session.dispose();
      this.sessions.delete(session);
    });
    session.start();
    return session;
  }

  /** Convenience: a connected in-memory link. Returns the HOST side transport for a driver. */
  connect(protocol: SimProtocol): { transport: VirtualEndpoint; session: ProtocolSession } {
    const [hostSide, machineSide] = createVirtualPair();
    const session = this.attach(machineSide, protocol);
    hostSide.onClose(() => void machineSide.close());
    return { transport: hostSide, session };
  }

  stop(): void {
    this.host.stop();
    for (const s of this.sessions) s.dispose();
    this.sessions.clear();
  }
}

/** Shorthand used by tests and the bridge. */
export function createSimulator(options: SimulatorOptions = {}): Simulator {
  return new Simulator(options);
}
