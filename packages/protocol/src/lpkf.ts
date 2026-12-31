/**
 * Shared ProtoMat profiles. Travel, spindle, tool slots, camera and vacuum
 * fitment are from published machine specifications. maxFeed is a provisional
 * simulator estimate. Device IDs and wire behavior are provisional — verify on hardware.
 */
function profile(controller: "SMCU2" | "SMCU4", z: number, maxRpm: number, toolSlots: number,
                 vacuumTable: true | "optional", camera: boolean | "optional", rv21DeviceId: number | null) {
  return {
    controller, protocol: controller === "SMCU2" ? "lpkf-smcu2" as const : "lpkf-smcu4" as const,
    travel: { x: 229, y: 305, z }, maxRpm, toolSlots, slots: toolSlots, maxFeed: 9000,
    vacuumTable, camera, rv21DeviceId,
  };
}

export const LPKF_MODELS = {
  // Published specifications: RPM and slots. Device identification is not used for S62.
  S62: profile("SMCU2", 35, 62000, 10, "optional", "optional", null),
  // Published specifications: RPM, slots and travel.
  S63: profile("SMCU4", 35, 60000, 15, "optional", true, 2),
  S103: profile("SMCU4", 35, 100000, 15, true, true, 1),
  // S64/S104 Z uses published material height, not layout thickness.
  // Published specifications: RPM and slots (15 + 5 optional). Device ID is provisional — verify on hardware.
  S64: profile("SMCU4", 26, 60000, 20, true, true, 2),
  // Published specifications: RPM. Slots (early versions had 15). Device ID is provisional — verify on hardware.
  S104: profile("SMCU4", 26, 100000, 20, true, true, 8),
  // Legacy profile, all fields provisional — verify on hardware.
  S43: profile("SMCU4", 35, 40000, 0, "optional", false, null),
};
export type LpkfModel = keyof typeof LPKF_MODELS;
