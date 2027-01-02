/**
 * Streamable HTTP transport routes for Knowledge MCP.
 *
 * Disabled by default; enabled via KNOWLEDGE_MCP_HTTP_ENABLED=true.
 * Uses the stateless Web Standard Streamable HTTP transport from
 * @modelcontextprotocol/sdk so every request gets an isolated MCP server
 * instance bound to its authenticated tenant (x-tdai-service-id).
 *
 * Security invariants:
 * - Fail-closed authentication: requires KNOWLEDGE_SERVICE_KEY to be configured
 *   and matched via `Authorization: Bearer <serviceKey>`.
 * - Tenant isolation: requires non-empty `x-tdai-service-id` and forwards it
 *   on every downstream knowledge API call made by MCP tools.
 * - Stateless mode: no shared sessions across requests or tenants.
 */

import { Hono } from "hono";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { extractServiceId, wrapError } from "../api-helpers.js";
import { verifyBearer, type KnowledgeAuthConfig } from "../middleware/auth.js";
import { createMcpServer } from "./server.js";
import { createLogger } from "../logger.js";

const log = createLogger("mcp-http-routes");

export interface McpHttpRoutesOptions {
  /** Base URL of the knowledge HTTP API (e.g. http://127.0.0.1:8421). */
  apiBaseUrl: string;
  /** Knowledge API route prefix (default: /v3). */
  apiPrefix?: string;
  /** Service authentication config (must have a non-empty serviceKey). */
  auth: KnowledgeAuthConfig;
  /** Route path to mount (default: /mcp). */
  path?: string;
}

export function createMcpHttpRoutes(opts: McpHttpRoutesOptions): Hono {
  const app = new Hono();
  const routePath = opts.path ?? "/mcp";

  app.all(routePath, async (c) => {
    // 1. Fail-closed service authentication.
    if (!opts.auth.serviceKey) {
      log.warn("rejected MCP HTTP request: KNOWLEDGE_SERVICE_KEY is not configured");
      return c.json(
        wrapError(401, "unauthorized: KNOWLEDGE_SERVICE_KEY must be configured for MCP HTTP transport"),
        401,
      );
    }

    if (!verifyBearer(c.req.header("authorization"), opts.auth.serviceKey)) {
      log.warn(`rejected unauthenticated MCP HTTP request: ${c.req.method} ${c.req.path}`);
      return c.json(wrapError(401, "unauthorized: valid service key required"), 401);
    }

    // 2. Stateless Streamable HTTP accepts POST only.
    if (c.req.method !== "POST") {
      return c.json(
        wrapError(405, "method not allowed: stateless MCP HTTP transport supports POST only"),
        405,
        { Allow: "POST" },
      );
    }

    // 3. Require valid tenant identity and bind it to this request's server instance.
    const serviceId = extractServiceId(c.req.header("x-tdai-service-id"));
    if (!serviceId) {
      return c.json(wrapError(400, "missing or invalid required header: x-tdai-service-id"), 400);
    }

    // Read JSON via Hono's cached request body so global middleware (e.g. accessLog)
    // that reads c.req.text() does not leave c.req.raw.body exhausted for the SDK.
    let parsedBody: unknown;
    try {
      parsedBody = await c.req.json();
    } catch {
      return c.json(wrapError(400, "invalid JSON body"), 400);
    }

    const server = createMcpServer({
      baseUrl: opts.apiBaseUrl,
      apiPrefix: opts.apiPrefix,
      token: opts.auth.serviceKey,
      serviceId,
    });

    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });

    try {
      await server.connect(transport);
      return await transport.handleRequest(c.req.raw, { parsedBody });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error(`MCP HTTP request failed: ${msg}`);
      return c.json(wrapError(500, "internal MCP transport error"), 500);
    } finally {
      await Promise.allSettled([transport.close(), server.close()]);
    }
  });

  return app;
}
