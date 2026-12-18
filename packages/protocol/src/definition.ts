/**
 * Machine definition: the static description of a machine (what a vendor machine settings file or a
 * simulator preset provides). Kept separate from live state and calibration.
 */
import { z } from "zod/v4";
import { CapabilitiesSchema, Vec3Schema } from "./machine";
import { Point2Schema } from "./job";

export const MachineDefinitionSchema = z.object({
  id: z.string(),
  name: z.string(),
  vendor: z.string(),
  driver: z.string(),
  capabilities: CapabilitiesSchema,
  homePosition: Vec3Schema.optional(),
  toolChangePosition: Vec3Schema.optional(),
  toolSlots: z.array(Point2Schema).default([]),
  notes: z.array(z.string()).default([]),
});
export type MachineDefinition = z.infer<typeof MachineDefinitionSchema>;
