/** Every bridge tool, in registration order, plus a helper that builds the ToolRegistry. */
import { ToolRegistry } from "@fab-mill/core";
import type { BridgeServices } from "../services";
import { camPcbJob } from "./cam";
import * as m from "./machine";
import { simTrace } from "./sim";

export * from "./machine";
export { camPcbJob } from "./cam";
export { simTrace } from "./sim";

export function createToolRegistry(services: BridgeServices): ToolRegistry<BridgeServices> {
  return new ToolRegistry<BridgeServices>(services)
    .register(m.machineListDrivers)
    .register(m.machineListPresets)
    .register(m.machineListSessions)
    .register(m.machineStatus)
    .register(m.machineInfo)
    .register(m.jobStatus)
    .register(camPcbJob)
    .register(simTrace)
    .register(m.machineConnect)
    .register(m.machineDisconnect)
    .register(m.machineHome)
    .register(m.machineUnlock)
    .register(m.machineJog)
    .register(m.machineSetWorkOrigin)
    .register(m.machineToolChange)
    .register(m.machineSpindle)
    .register(m.machineSetOutput)
    .register(m.machineSendCommand)
    .register(m.machineRunGcode)
    .register(m.machineFeedHold)
    .register(m.machineResume)
    .register(m.machineAbort)
    .register(m.jobCancel);
}
