/**
 * cam toolset: Gerber / Excellon → G-code. Pure computation (read-only), so it is callable from
 * remote clients when the file contents are passed inline; reading local file paths is limited
 * to local callers so a remote peer cannot use the bridge to read arbitrary files.
 */
import { z } from "zod/v4";
import { defineTool, ToolError } from "@fab-mill/core";
import { excellonToJob, generatePcbJob, type PcbCamOptionsInput } from "@fab-mill/cam";
import type { BridgeServices } from "../services";

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: false } as const;

async function source(
  services: BridgeServices,
  remote: boolean,
  label: string,
  text: string | undefined,
  path: string | undefined,
): Promise<string | undefined> {
  if (text !== undefined && path !== undefined) {
    throw new ToolError("invalid_args", `give ${label} or ${label}Path, not both`);
  }
  if (path === undefined) return text;
  if (remote) throw new ToolError("precondition", `${label}Path is only accepted from local callers`);
  try {
    return await services.readFile(path);
  } catch (err) {
    throw new ToolError("not_found", `cannot read ${label} file ${path}: ${String(err)}`);
  }
}

export const camPcbJob = defineTool({
  name: "cam_pcb_job",
  toolset: "cam",
  description:
    "Generate a PCB milling job (isolation, drilling, outline) and its G-code from Gerber copper, optional Edge.Cuts Gerber and optional Excellon drill (file contents or local paths). With only a drill file, produces a drill-only job.",
  inputSchema: {
    copper: z.string().optional().describe("Copper layer Gerber contents"),
    copperPath: z.string().optional(),
    edge: z.string().optional().describe("Edge.Cuts Gerber contents"),
    edgePath: z.string().optional(),
    drill: z.string().optional().describe("Excellon drill file contents"),
    drillPath: z.string().optional(),
    options: z.record(z.string(), z.unknown()).optional().describe("PcbCamOptions overrides"),
    includeGcode: z.boolean().default(true),
  },
  annotations: READ_ONLY,
  localOnly: false,
  handler: async (input, services: BridgeServices, ctx) => {
    const remote = ctx.remote ?? false;
    const copper = await source(services, remote, "copper", input.copper, input.copperPath);
    const edge = await source(services, remote, "edge", input.edge, input.edgePath);
    const drill = await source(services, remote, "drill", input.drill, input.drillPath);
    const options = (input.options ?? {}) as PcbCamOptionsInput;
    try {
      if (copper === undefined) {
        if (drill === undefined) {
          throw new ToolError("invalid_args", "give at least copper (Gerber) or drill (Excellon)");
        }
        const r = excellonToJob(drill, options);
        return {
          kind: "drill" as const,
          name: r.job.name,
          lineCount: r.gcode.length,
          warnings: r.warnings,
          sourceOffset: r.sourceOffset,
          holes: r.drill.holes.length,
          job: r.job,
          ...(input.includeGcode ? { gcode: r.gcode } : {}),
        };
      }
      const r = generatePcbJob({
        copper,
        ...(edge !== undefined ? { edge } : {}),
        ...(drill !== undefined ? { drill } : {}),
        options,
      });
      return {
        kind: "pcb" as const,
        name: r.job.name,
        lineCount: r.gcode.length,
        warnings: r.warnings,
        board: { width: r.board.width, height: r.board.height, sourceOffset: r.board.sourceOffset },
        stats: r.stats,
        job: r.job,
        ...(input.includeGcode ? { gcode: r.gcode } : {}),
      };
    } catch (err) {
      if (err instanceof ToolError) throw err;
      throw new ToolError("invalid_args", `CAM failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  },
});
