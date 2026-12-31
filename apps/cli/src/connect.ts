/**
 * Build a transport + driver from CLI flags: --sim [preset] (default), --tcp host:port or
 * --serial <path>. Real hardware (tcp/serial) needs --allow-hardware.
 */
import { assertHardwareAllowed, ToolError, type MachineDriver, type Transport } from "@fab-mill/core";
import { createSmcu4ObservedDialect } from "@fab-mill/driver-lpkf";
import { createSimulator, type SimProtocol, type Simulator } from "@fab-mill/simulator";
import { createSerialTransport, createTcpTransport } from "@fab-mill/transport-serial";
import { createCliRegistry } from "./registry";

export interface ConnectFlags {
  driver?: string;
  model?: string;
  observed?: boolean;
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

const SIM_PROTOCOL: Record<string, SimProtocol> = { grbl: "grblhal", carvera: "makera", lpkf: "lpkf", "lpkf-smcu2": "lpkf-smcu2" };
const DEFAULT_PRESET: Record<string, string> = { grbl: "fabmill-v1", carvera: "carvera-c1", lpkf: "lpkf-s63", "lpkf-smcu2": "lpkf-s62" };

/** Simulator preset implied by the flags: --sim <preset>, else the driver's default machine. */
export function simPresetFor(flags: ConnectFlags): string {
  if (flags.sim && flags.sim !== "true") return flags.sim;
  if (flags.model) return `lpkf-${flags.model.toLowerCase()}`;
  if (flags.protocol === "lpkf-smcu2") return "lpkf-s62";
  if (flags.protocol === "lpkf-smcu4" || flags.protocol === "lpkf") return "lpkf-s63";
  return DEFAULT_PRESET[flags.driver ?? "grbl"] ?? "fabmill-v1";
}

export async function openConnection(flags: ConnectFlags): Promise<Connection> {
  const hardware = Boolean(flags.tcp || flags.serial);
  const preset = simPresetFor(flags);
  const inferred = !hardware && preset.startsWith("lpkf-") ? preset.slice(5).toUpperCase() : undefined;
  const model = flags.model?.toUpperCase() ?? inferred;
  const driverId = flags.driver ?? (model === "S62" ? "lpkf-smcu2" : model ? "lpkf" : "grbl");
  if (flags.model && inferred && model !== inferred)
    throw new ToolError("invalid_args", "Model and preset disagree");
  if (model && driverId.startsWith("lpkf") && (driverId === "lpkf-smcu2") !== (model === "S62"))
    throw new ToolError("invalid_args", "Use lpkf-smcu2 for S62 and lpkf for SMCU4");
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
    sim = createSimulator({ preset });
    const protocol = (flags.protocol as SimProtocol | undefined) ?? SIM_PROTOCOL[driverId]!;
    transport = sim.connect(protocol).transport;
    describe = `simulator ${preset} (${protocol})`;
  }
  assertHardwareAllowed(transport, flags["allow-hardware"] ?? false);
  const driver = factory.create(transport, {
    ...(driverId === "grbl" ? { pollIntervalMs: 0 } : {}),
    ...(driverId.startsWith("lpkf") && model ? { model } : {}),
    ...(driverId === "lpkf" && (inferred || flags.observed)
      ? { dialect: createSmcu4ObservedDialect(model ?? "S63") } : {}),
  });
  try {
    await driver.connect();
  } catch (err) {
    await driver.disconnect().catch(() => {});
    sim?.stop();
    throw err;
  }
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
