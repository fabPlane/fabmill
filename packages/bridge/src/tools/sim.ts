/**
 * sim toolset: inspect what a simulator session has done so far (job summary + top-down SVG of
 * every move). Read-only; only valid for sessions connected with transport kind "simulator".
 */
import { z } from "zod/v4";
import { defineTool, ToolError } from "@fab-mill/core";
import { buildSummary, renderTraceSvg } from "@fab-mill/simulator";
import type { BridgeServices } from "../services";

export const simTrace = defineTool({
  name: "sim_trace",
  toolset: "sim",
  description:
    "Summary (bounds, travel, time, tools, errors) and an SVG render of everything a simulator session has executed.",
  inputSchema: {
    sessionId: z.string().min(1),
    includeSvg: z.boolean().default(true),
    title: z.string().optional(),
  },
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  localOnly: false,
  handler: (input, services: BridgeServices) => {
    const s = services.sessions.get(input.sessionId);
    if (!s.simulator) {
      throw new ToolError("precondition", `session ${input.sessionId} is not a simulator session`);
    }
    const summary = buildSummary(s.simulator.machine);
    if (!input.includeSvg) return { summary };
    const svg = renderTraceSvg(s.simulator.machine.recorder, {
      summary,
      title: input.title ?? `fab_mill simulator: ${s.info.model}`,
    });
    return { summary, svg };
  },
});
