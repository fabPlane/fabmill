/** Driver registry for the CLI: every driver this repo ships. */
import { DriverRegistry } from "@fab-mill/core";
import { carveraDriver } from "@fab-mill/driver-carvera";
import { grblDriver } from "@fab-mill/driver-grbl";
import { lpkfDriver, lpkfSmcu2Driver } from "@fab-mill/driver-lpkf";

export function createCliRegistry(): DriverRegistry {
  return new DriverRegistry().register(grblDriver).register(carveraDriver).register(lpkfDriver).register(lpkfSmcu2Driver);
}
