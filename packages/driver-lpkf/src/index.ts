/** Provisional ProtoMat SMCU4 and SMCU2 drivers. */
import type { DriverFactory, Transport } from "@fab-mill/core";
import { LpkfDriver, type LpkfDriverOptions } from "./driver";

export * from "./telegram";
export * from "./commands";
export * from "./errors";
export * from "./dialect";
export * from "./link";
export * from "./translate";
export * from "./smcu2";
export * from "./driver";

export const lpkfDriver: DriverFactory<LpkfDriverOptions> = {
  id: "lpkf",
  name: "LPKF ProtoMat (SMCU4)",
  description:
    "LPKF ProtoMat S43/S63/S64/S103/S104 (SMCU4): CRC-32 framed telegrams with HPGL-style commands. Provisional dialect — not yet verified against hardware.",
  protocols: ["lpkf-smcu4"],
  provisional: true,
  create(transport: Transport, options?: LpkfDriverOptions) {
    return new LpkfDriver(transport, options);
  },
};
