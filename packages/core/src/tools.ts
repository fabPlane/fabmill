/**
 * defineTool: the fabDesk tool pattern. One definition → MCP tool, HTTP POST /tools/:name, and a
 * descriptor list. Handlers receive validated input plus a caller-supplied context (services).
 */
import { z } from "zod/v4";
import type { ToolAnnotations, ToolDescriptor } from "@fab-mill/protocol";
import { ToolError } from "./errors";

export interface ToolCallContext {
  signal?: AbortSignal;
  /** True when the call comes from a remote/relay client (localOnly tools are refused). */
  remote?: boolean;
  progress?: (fraction: number, note?: string) => void;
}

export interface ToolDefinition<Shape extends z.ZodRawShape, Services, Result> {
  name: string;
  toolset: string;
  description: string;
  inputSchema: Shape;
  annotations: ToolAnnotations;
  /** Moves hardware / changes machine state: never callable from remote clients. */
  localOnly: boolean;
  longRunning?: boolean;
  handler: (
    input: z.infer<z.ZodObject<Shape>>,
    services: Services,
    ctx: ToolCallContext,
  ) => Promise<Result> | Result;
}

export type AnyTool<Services> = ToolDefinition<z.ZodRawShape, Services, unknown>;

export function defineTool<Shape extends z.ZodRawShape, Services, Result>(
  def: ToolDefinition<Shape, Services, Result>,
): ToolDefinition<Shape, Services, Result> {
  if (!/^[a-z][a-z0-9_]*$/.test(def.name)) {
    throw new ToolError("invalid_args", `tool name "${def.name}" must be snake_case`);
  }
  if (def.annotations.destructiveHint && def.annotations.readOnlyHint) {
    throw new ToolError("invalid_args", `tool "${def.name}" cannot be both destructive and read-only`);
  }
  return def;
}

export class ToolRegistry<Services> {
  private tools = new Map<string, AnyTool<Services>>();

  constructor(private readonly services: Services) {}

  register<Shape extends z.ZodRawShape, R>(tool: ToolDefinition<Shape, Services, R>): this {
    if (this.tools.has(tool.name)) throw new ToolError("invalid_args", `duplicate tool ${tool.name}`);
    this.tools.set(tool.name, tool as unknown as AnyTool<Services>);
    return this;
  }

  get(name: string): AnyTool<Services> {
    const t = this.tools.get(name);
    if (!t) throw new ToolError("not_found", `unknown tool "${name}"`);
    return t;
  }

  all(): AnyTool<Services>[] {
    return [...this.tools.values()];
  }

  describe(): ToolDescriptor[] {
    return this.all().map((t) => ({
      name: t.name,
      toolset: t.toolset,
      description: t.description,
      annotations: t.annotations,
      localOnly: t.localOnly,
      longRunning: t.longRunning ?? false,
      inputSchema: z.toJSONSchema(z.object(t.inputSchema)) as Record<string, unknown>,
    }));
  }

  async call(name: string, rawInput: unknown, ctx: ToolCallContext = {}): Promise<unknown> {
    const tool = this.get(name);
    if (tool.localOnly && ctx.remote) {
      throw new ToolError("precondition", `tool "${name}" is localOnly and cannot be called remotely`);
    }
    const parsed = z.object(tool.inputSchema).safeParse(rawInput ?? {});
    if (!parsed.success) {
      throw new ToolError("invalid_args", z.prettifyError(parsed.error), parsed.error.issues);
    }
    return tool.handler(parsed.data, this.services, ctx);
  }
}
