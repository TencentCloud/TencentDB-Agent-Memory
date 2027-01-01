/**
 * MCP stdio server — exposes knowledge query tools to LLM agents.
 *
 * Runs as a separate process with stdio transport. When an agent calls a tool,
 * the server forwards the request to the Hono HTTP API via callApi().
 *
 * Usage:
 *   KNOWLEDGE_API_URL=http://localhost:8421 KNOWLEDGE_SERVICE_ID=default node dist/mcp/server.mjs
 *
 * The agent connects via stdio; the server translates tool calls to HTTP
 * requests against the knowledge service. `x-tdai-service-id` is taken from
 * KNOWLEDGE_SERVICE_ID (default: "default").
 */

import { pathToFileURL } from "node:url";

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

import { MCP_TOOLS, type McpToolDef } from "./tools.js";
import { callApi, type HttpClientOptions } from "./http-client.js";
import { createLogger } from "../logger.js";

// stdout carries JSON-RPC frames, so MCP diagnostics must go to stderr only.
const log = createLogger("mcp-server", { stderrOnly: true });

export function createMcpServer(httpOpts: HttpClientOptions): Server {
  const toolMap = new Map<string, McpToolDef>();
  for (const tool of MCP_TOOLS) {
    toolMap.set(tool.name, tool);
  }

  const server = new Server(
    { name: "knowledge-mcp", version: "0.1.0" },
    { capabilities: { tools: {} } },
  );

  // List tools
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    return {
      tools: MCP_TOOLS.map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
      })),
    };
  });

  // Call tool
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    const tool = toolMap.get(name);
    if (!tool) {
      log.warn(`Unknown tool requested: "${name}"`);
      return {
        content: [{ type: "text", text: `Unknown tool: ${name}` }],
        isError: true,
      };
    }

    const body = (args ?? {}) as Record<string, unknown>;
    try {
      const data = await callApi(httpOpts, tool.endpoint, body);

      // The code-graph query endpoints return {text, isError} — pass through directly
      if (data && typeof data === "object" && "text" in data && "isError" in data) {
        const result = data as { text: string; isError: boolean };
        return {
          content: [{ type: "text", text: result.text || "(empty result)" }],
          isError: result.isError,
        };
      }

      // Other endpoints return structured data — serialize as JSON
      return {
        content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        isError: false,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error(`tool ${name} failed: ${msg}`);
      return {
        content: [{ type: "text", text: `Error: ${msg}` }],
        isError: true,
      };
    }
  });

  return server;
}

export interface StartMcpServerOptions {
  baseUrl?: string;
  token?: string;
  serviceId?: string;
}

/**
 * Start the MCP stdio server. Exported for the package bin launcher
 * (`bin/mcp.mjs`): importing this module alone does not start it, because the
 * direct-run guard below only matches when this file is process.argv[1].
 */
export function startMcpServer(opts: StartMcpServerOptions = {}): void {
  const baseUrl = opts.baseUrl ?? (process.env.KNOWLEDGE_API_URL || "http://localhost:8421");
  const token = opts.token ?? process.env.KNOWLEDGE_API_TOKEN;
  const serviceId = opts.serviceId ?? (process.env.KNOWLEDGE_SERVICE_ID || "default");

  log.info(`MCP server starting, API URL: ${baseUrl}`);

  const server = createMcpServer({ baseUrl, token, serviceId });
  const transport = new StdioServerTransport();

  server.connect(transport).then(() => {
    log.info("MCP server connected via stdio");
  }).catch((err) => {
    log.error(`Failed to connect: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}

// Start server when run directly. pathToFileURL normalizes Windows
// drive-letter paths (D:\...) to the file:///D:/... form used by import.meta.url.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startMcpServer();
}
