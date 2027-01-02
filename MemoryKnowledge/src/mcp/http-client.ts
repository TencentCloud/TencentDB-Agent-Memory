/**
 * HTTP client — forwards MCP tool calls to the Hono knowledge API.
 *
 * Each MCP tool maps to a POST endpoint on the knowledge service.
 * The client sends the tool arguments as JSON body and returns the
 * ApiResponseEnvelope data field (or error).
 */

import { createLogger } from "../logger.js";

// stdout carries JSON-RPC frames, so MCP diagnostics must go to stderr only.
const log = createLogger("mcp-http", { stderrOnly: true });

export interface HttpClientOptions {
  baseUrl: string;
  /** API prefix without trailing slash (default: "/v3"). */
  apiPrefix?: string;
  /** Optional bearer token for auth. */
  token?: string;
  /** Optional tenant/instance identifier forwarded as x-tdai-service-id. */
  serviceId?: string;
}

export interface ApiResponse {
  code: number;
  message: string;
  data: unknown;
}

/**
 * Call a knowledge API endpoint.
 * @param endpoint Path without /v3 prefix (e.g. "/wiki/search", "/code-graph/search")
 * @param body Request body
 * @returns The ApiResponseEnvelope data field on success, or throws on error.
 */
export async function callApi(
  opts: HttpClientOptions,
  endpoint: string,
  body: Record<string, unknown>,
): Promise<unknown> {
  const prefix = opts.apiPrefix ? `/${opts.apiPrefix.replace(/^\/+|\/+$/g, "")}` : "/v3";
  const url = `${opts.baseUrl.replace(/\/$/, "")}${prefix}${endpoint}`;
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (opts.token) headers["Authorization"] = `Bearer ${opts.token}`;
  if (opts.serviceId) headers["x-tdai-service-id"] = opts.serviceId;

  log.debug(`POST ${url}`);

  let resp: Response;
  try {
    resp = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.error(`fetch failed for ${endpoint}: ${msg}`);
    throw err;
  }

  let json: ApiResponse;
  try {
    json = (await resp.json()) as ApiResponse;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.error(`JSON parse failed for ${endpoint} (status=${resp.status}): ${msg}`);
    throw new Error(`API error: ${resp.status} (invalid JSON)`);
  }

  if (resp.status >= 400 || json.code !== 0) {
    log.warn(`API error on ${endpoint}: status=${resp.status} code=${json.code} message="${json.message}"`);
    throw new Error(json.message || `API error: ${resp.status}`);
  }

  return json.data;
}
