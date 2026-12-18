/** The bridge's default driver set: every first-party driver package. */
import { DriverRegistry } from "@fab-mill/core";
import { carveraDriver } from "@fab-mill/driver-carvera";
import { grblDriver } from "@fab-mill/driver-grbl";
import { lpkfDriver } from "@fab-mill/driver-lpkf";

export function createDefaultRegistry(): DriverRegistry {
  return new DriverRegistry().register(grblDriver).register(carveraDriver).register(lpkfDriver);
}
