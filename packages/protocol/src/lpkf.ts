/**
 * Shared ProtoMat profiles. Controller and protocol family are confirmed by static
 * analysis (wire implementations remain provisional). Travel, camera and vacuum
 * fitment are datasheet values. maxFeed is a provisional simulator estimate.
 * RPM, magazine capacity and RV21 sources are listed per row below.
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
  // Datasheet RPM and slots. Static analysis confirms identification unsupported.
  S62: profile("SMCU2", 35, 62000, 10, "optional", "optional", null),
  // Static analysis confirms RPM, slots and RV21 for S63 and S103.
  S63: profile("SMCU4", 35, 60000, 15, "optional", true, 2),
  S103: profile("SMCU4", 35, 100000, 15, true, true, 1),
  // S64/S104 Z uses datasheet material height, not layout thickness.
  // Datasheet RPM and slots (15 + 5 optional). Provisional S63-compatible ID.
  S64: profile("SMCU4", 26, 60000, 20, true, true, 2),
  // Static analysis confirms RPM. Datasheet slots (early versions had 15).
  // Provisional ID based on early device checks.
  S104: profile("SMCU4", 26, 100000, 20, true, true, 8),
  // Legacy profile, all fields provisional.
  S43: profile("SMCU4", 35, 40000, 0, "optional", false, null),
};
export type LpkfModel = keyof typeof LPKF_MODELS;
