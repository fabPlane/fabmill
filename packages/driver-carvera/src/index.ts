/** @fab-mill/driver-carvera: Makera Carvera / Carvera Air driver (framed "makera" and legacy text modes). */
import type { DriverFactory, Transport } from "@fab-mill/core";
import { CarveraDriver, type CarveraDriverOptions } from "./driver";

export * from "./frame";
export * from "./status";
export * from "./safety";
export * from "./driver";

export const carveraDriver: DriverFactory<CarveraDriverOptions> = {
  id: "carvera",
  name: "Makera Carvera",
  description:
    "Makera Carvera (C1) / Carvera Air: 0x8668 CRC-16 framed protocol or legacy Smoothie text mode, auto-detected",
  protocols: ["makera", "text"],
  create(transport: Transport, options?: CarveraDriverOptions) {
    return new CarveraDriver(transport, options);
  },
};
