/** @fab-mill/driver-grbl: Grbl 1.1 / grblHAL driver (primary target for the fabmill-v1 machine). */
import type { DriverFactory, Transport } from "@fab-mill/core";
import { GrblDriver, type GrblDriverOptions } from "./driver";

export * from "./driver";
export * from "./status";

export const grblDriver: DriverFactory<GrblDriverOptions> = {
  id: "grbl",
  name: "Grbl / grblHAL",
  description: "Grbl 1.1 and grblHAL controllers (fabPlane mill v1: Teensy 4.1 + grblHAL). Character-counting streaming.",
  protocols: ["grbl", "grblhal"],
  create: (transport: Transport, options?: GrblDriverOptions) => new GrblDriver(transport, options ?? {}),
};
