/**
 * MCP adapter: every defineTool entry becomes an MCP tool (zod raw shape as input schema,
 * readOnly/destructive hints as annotations, localOnly/toolset in _meta). Calls go through the
 * ToolRegistry so localOnly is enforced the same way as over HTTP.
 *
 * Served two ways:
 *  - POST /mcp: the SDK's WebStandardStreamableHTTPServerTransport in stateless JSON-response
 *    mode, one McpServer per request (so the caller's remote/local status is per request).
 *  - stdio (`fab-mill bridge --stdio`): StdioServerTransport; stdout carries MCP only.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { logger, toToolError, type ToolRegistry } from "@fab-mill/core";
import { BRIDGE_VERSION } from "./config";

export interface McpServerOptions {
  /** Treat every call as coming from a remote client (localOnly tools refused). */
  remote?: boolean;
}

function textResult(value: unknown): CallToolResult {
  const text = typeof value === "string" ? value : JSON.stringify(value ?? null, null, 2);
  const structured =
    value !== null && typeof value === "object" && !Array.isArray(value)
      ? { structuredContent: value as Record<string, unknown> }
      : {};
  return { content: [{ type: "text", text }], ...structured };
}

/** Build an SDK McpServer exposing every tool in the registry. */
export function createMcpServer<S>(tools: ToolRegistry<S>, opts: McpServerOptions = {}): McpServer {
  const server = new McpServer(
    { name: "fab-mill-bridge", version: BRIDGE_VERSION },
    { capabilities: { tools: {} } },
  );
  for (const tool of tools.all()) {
    const name = tool.name;
    const callback = async (
      args: Record<string, unknown>,
      extra: { signal: AbortSignal },
    ): Promise<CallToolResult> => {
      try {
        const result = await tools.call(name, args, {
          signal: extra.signal,
          remote: opts.remote ?? false,
        });
        return textResult(result);
      } catch (err) {
        const te = toToolError(err);
        return {
          isError: true,
          content: [{ type: "text", text: `${te.code}: ${te.message}` }],
        };
      }
    };
    server.registerTool(
      name,
      {
        title: name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        annotations: {
          title: name,
          readOnlyHint: tool.annotations.readOnlyHint,
          destructiveHint: tool.annotations.destructiveHint,
          openWorldHint: tool.annotations.openWorldHint,
          idempotentHint: false,
        },
        _meta: {
          toolset: tool.toolset,
          localOnly: tool.localOnly,
          longRunning: tool.longRunning ?? false,
        },
      },
      callback as never,
    );
  }
  return server;
}

/** Handle one MCP-over-HTTP request (stateless; a fresh server + transport per request). */
export async function handleMcpHttpRequest<S>(
  req: Request,
  tools: ToolRegistry<S>,
  opts: McpServerOptions = {},
): Promise<Response> {
  const server = createMcpServer(tools, opts);
  // No sessionIdGenerator = stateless mode.
  const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
  await server.connect(transport);
  try {
    return await transport.handleRequest(req);
  } finally {
    void server.close().catch(() => {});
  }
}

/** Serve MCP over stdin/stdout. Logs go to stderr; resolves once the transport is connected. */
export async function serveStdioMcp<S>(
  tools: ToolRegistry<S>,
  opts: { onClose?: () => void } = {},
): Promise<{ server: McpServer; close(): Promise<void> }> {
  const server = createMcpServer(tools, { remote: false });
  const transport = new StdioServerTransport();
  transport.onclose = () => opts.onClose?.();
  await server.connect(transport);
  logger.info("bridge: MCP on stdio ready");
  return { server, close: () => server.close() };
}
