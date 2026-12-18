import { describe, expect, test } from "bun:test";
import { JobSchema, MachineEventSchema, ToolDescriptorSchema, ConnectRequestSchema } from "../src";

describe("protocol schemas", () => {
  test("job defaults are filled", () => {
    const job = JobSchema.parse({
      name: "t",
      operations: [{ kind: "drill", tool: 2, depth: -1.8, holes: [{ x: 1, y: 2 }] }],
    });
    expect(job.units).toBe("mm");
    expect(job.safeZ).toBe(3);
    expect(job.tools).toEqual([]);
  });
  test("tool names must be snake_case", () => {
    const base = {
      toolset: "machine",
      description: "",
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      localOnly: false,
      longRunning: false,
      inputSchema: {},
    };
    expect(ToolDescriptorSchema.safeParse({ ...base, name: "machine_status" }).success).toBe(true);
    expect(ToolDescriptorSchema.safeParse({ ...base, name: "machine.status" }).success).toBe(false);
  });
  test("machine events discriminate on type", () => {
    const ev = MachineEventSchema.parse({ type: "machine.alarm", sessionId: "s", code: "2", message: "soft limit" });
    expect(ev.type).toBe("machine.alarm");
  });
  test("connect requests default to no hardware", () => {
    const req = ConnectRequestSchema.parse({ driver: "grbl", transport: { kind: "simulator" } });
    expect(req.allowHardware).toBe(false);
    expect(req.transport.kind === "simulator" && req.transport.preset).toBe("fabmill-v1");
  });
});
