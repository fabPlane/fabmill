/**
 * SMCU2 (ProtoMat S62 / S100 / H60 / H100 / X60) — placeholder only. These controllers speak
 * framed packets over RS-232;
 * the frame layout is [U], so nothing is implemented. Any attempt to use it throws.
 */
import { ToolError, type DriverFactory, type MachineDriver, type Transport } from "@fab-mill/core";

export const SMCU2_NOT_IMPLEMENTED = "SMCU2 not implemented (framing unknown)";

/** Always throws ToolError("unavailable"). */
export function smcu2Placeholder(_transport?: Transport): never {
  throw new ToolError("unavailable", SMCU2_NOT_IMPLEMENTED);
}

/** Registry entry so the family is discoverable; create() always throws. */
export const lpkfSmcu2Driver: DriverFactory = {
  id: "lpkf-smcu2",
  name: "LPKF ProtoMat (SMCU2) — not implemented",
  description: "Placeholder for S62/S100-class SMCU2 controllers; the framing is not yet known.",
  protocols: ["lpkf-smcu2"],
  provisional: true,
  create(transport: Transport): MachineDriver {
    return smcu2Placeholder(transport);
  },
};
