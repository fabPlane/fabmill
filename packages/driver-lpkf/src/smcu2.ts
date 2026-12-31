import type { DriverFactory, Transport } from "@fab-mill/core";
import { provisionalSmcu2Dialect } from "./dialect";
import { LpkfDriver, type LpkfDriverOptions } from "./driver";

export class LpkfSmcu2Driver extends LpkfDriver {
  constructor(transport: Transport, options: LpkfDriverOptions = {}) {
    super(transport, { ...options, dialect: provisionalSmcu2Dialect });
  }
}

export const lpkfSmcu2Driver: DriverFactory<LpkfDriverOptions> = {
  id: "lpkf-smcu2",
  name: "LPKF ProtoMat S62 (SMCU2)",
  description: "Provisional ASCII HPGL line protocol for S62.",
  protocols: ["lpkf-smcu2"],
  provisional: true,
  create: (transport, options) => new LpkfSmcu2Driver(transport, options),
};
