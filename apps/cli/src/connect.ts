/**
 * Build a transport + driver from CLI flags: --sim [preset] (default), --tcp host:port or
 * --serial <path>. Real hardware (tcp/serial) needs --allow-hardware.
 */
import { assertHardwareAllowed, ToolError, type MachineDriver, type Transport } from "@fab-mill/core";
import { createSimulator, type SimProtocol, type Simulator } from "@fab-mill/simulator";
import { createSerialTransport, createTcpTransport } from "@fab-mill/transport-serial";
import { createCliRegistry } from "./registry";

export interface ConnectFlags {
  driver?: string;
  sim?: string;
  protocol?: string;
  tcp?: string;
  serial?: string;
  baud?: string;
  "allow-hardware"?: boolean;
}

export interface Connection {
  driver: MachineDriver;
  transport: Transport;
  sim: Simulator | null;
  describe: string;
  close(): Promise<void>;
}

const SIM_PROTOCOL: Record<string, SimProtocol> = { grbl: "grblhal", carvera: "makera", lpkf: "lpkf" };
const DEFAULT_PRESET: Record<string, string> = { grbl: "fabmill-v1", carvera: "carvera-c1", lpkf: "lpkf-s63" };

/** Simulator preset implied by the flags: --sim <preset>, else the driver's default machine. */
export function simPresetFor(flags: ConnectFlags): string {
  return flags.sim && flags.sim !== "true" ? flags.sim : (DEFAULT_PRESET[flags.driver ?? "grbl"] ?? "fabmill-v1");
}

export async function openConnection(flags: ConnectFlags): Promise<Connection> {
  const driverId = flags.driver ?? "grbl";
  const factory = createCliRegistry().get(driverId);
  let transport: Transport;
  let sim: Simulator | null = null;
  let describe: string;
  if (flags.tcp) {
    const [host, port] = flags.tcp.split(":");
    if (!host || !port) throw new ToolError("invalid_args", "--tcp expects host:port");
    transport = createTcpTransport({ host, port: Number(port) });
    describe = `tcp://${flags.tcp}`;
  } else if (flags.serial) {
    transport = createSerialTransport({ path: flags.serial, baudRate: Number(flags.baud ?? 115200) });
    describe = `serial ${flags.serial}`;
  } else {
    const preset = simPresetFor(flags);
    sim = createSimulator({ preset });
    const protocol = (flags.protocol as SimProtocol | undefined) ?? SIM_PROTOCOL[driverId]!;
    transport = sim.connect(protocol).transport;
    describe = `simulator ${preset} (${protocol})`;
  }
  assertHardwareAllowed(transport, flags["allow-hardware"] ?? false);
  const driver = factory.create(transport, driverId === "grbl" ? { pollIntervalMs: 0 } : {});
  await driver.connect();
  return {
    driver,
    transport,
    sim,
    describe,
    async close() {
      await driver.disconnect().catch(() => {});
      sim?.stop();
    },
  };
}
