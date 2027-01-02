import { serve, type ServerType } from "@hono/node-server";
import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../config.js";
import { accessLog } from "../middleware/response-envelope.js";
import { createMcpHttpRoutes } from "./http-routes.js";
import { MCP_TOOLS } from "./tools.js";

const SERVICE_KEY = "test-service-key-12345";

function mcpHeaders(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    Authorization: `Bearer ${SERVICE_KEY}`,
    "x-tdai-service-id": "tenant-a",
    ...overrides,
  };
}

describe("MCP Streamable HTTP transport", () => {
  let mockApiServer: ServerType;
  let mockApiBaseUrl: string;
  let receivedCalls: Array<{
    path: string;
    auth: string | undefined;
    serviceId: string | undefined;
    body: Record<string, unknown>;
  }>;

  beforeAll(async () => {
    receivedCalls = [];
    const mockApi = new Hono();

    mockApi.post("/v3/wiki/search", async (c) => {
      const body = (await c.req.json()) as Record<string, unknown>;
      const serviceId = c.req.header("x-tdai-service-id");
      receivedCalls.push({
        path: c.req.path,
        auth: c.req.header("authorization"),
        serviceId,
        body,
      });
      if (body.query === "trigger-upstream-error") {
        return c.json({ code: 500, message: "upstream boom", data: null }, 500);
      }
      return c.json({
        code: 0,
        message: "ok",
        data: { tenant: serviceId, query: body.query, results: [] },
      });
    });

    mockApi.post("/v3/code-graph/search", async (c) => {
      const body = (await c.req.json()) as Record<string, unknown>;
      const serviceId = c.req.header("x-tdai-service-id");
      receivedCalls.push({
        path: c.req.path,
        auth: c.req.header("authorization"),
        serviceId,
        body,
      });
      return c.json({
        code: 0,
        message: "ok",
        data: { text: `results for ${serviceId}:${String(body.query)}`, isError: false },
      });
    });

    mockApiServer = serve({ fetch: mockApi.fetch, port: 0 });
    await new Promise<void>((resolve) => {
      mockApiServer.once("listening", () => resolve());
    });
    const addr = mockApiServer.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Expected TCP address for mock API server");
    }
    mockApiBaseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      mockApiServer.close((err) => (err ? reject(err) : resolve()));
    });
  });

  beforeEach(() => {
    receivedCalls = [];
  });

  it("keeps MCP HTTP transport disabled by default in loadConfig()", () => {
    const prevEnabled = process.env.KNOWLEDGE_MCP_HTTP_ENABLED;
    const prevPath = process.env.KNOWLEDGE_MCP_HTTP_PATH;
    delete process.env.KNOWLEDGE_MCP_HTTP_ENABLED;
    delete process.env.KNOWLEDGE_MCP_HTTP_PATH;
    try {
      const cfg = loadConfig();
      expect(cfg.mcp.enabled).toBe(false);
      expect(cfg.mcp.path).toBe("/mcp");
    } finally {
      if (prevEnabled === undefined) delete process.env.KNOWLEDGE_MCP_HTTP_ENABLED;
      else process.env.KNOWLEDGE_MCP_HTTP_ENABLED = prevEnabled;
      if (prevPath === undefined) delete process.env.KNOWLEDGE_MCP_HTTP_PATH;
      else process.env.KNOWLEDGE_MCP_HTTP_PATH = prevPath;
    }
  });

  it("normalizes custom KNOWLEDGE_MCP_HTTP_PATH values", () => {
    const prevEnabled = process.env.KNOWLEDGE_MCP_HTTP_ENABLED;
    const prevPath = process.env.KNOWLEDGE_MCP_HTTP_PATH;
    process.env.KNOWLEDGE_MCP_HTTP_ENABLED = "true";
    process.env.KNOWLEDGE_MCP_HTTP_PATH = "custom/mcp/";
    try {
      const cfg = loadConfig();
      expect(cfg.mcp.enabled).toBe(true);
      expect(cfg.mcp.path).toBe("/custom/mcp");
    } finally {
      if (prevEnabled === undefined) delete process.env.KNOWLEDGE_MCP_HTTP_ENABLED;
      else process.env.KNOWLEDGE_MCP_HTTP_ENABLED = prevEnabled;
      if (prevPath === undefined) delete process.env.KNOWLEDGE_MCP_HTTP_PATH;
      else process.env.KNOWLEDGE_MCP_HTTP_PATH = prevPath;
    }
  });

  it("fails closed with 401 when KNOWLEDGE_SERVICE_KEY is empty", async () => {
    const app = createMcpHttpRoutes({
      apiBaseUrl: mockApiBaseUrl,
      auth: { serviceKey: "" },
    });

    const resp = await app.request("/mcp", {
      method: "POST",
      headers: mcpHeaders(),
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(resp.status).toBe(401);
  });

  it("rejects missing or invalid bearer tokens with 401", async () => {
    const app = createMcpHttpRoutes({
      apiBaseUrl: mockApiBaseUrl,
      auth: { serviceKey: SERVICE_KEY },
    });

    const missing = await app.request("/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "x-tdai-service-id": "tenant-a",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(missing.status).toBe(401);

    const wrong = await app.request("/mcp", {
      method: "POST",
      headers: mcpHeaders({ Authorization: "Bearer wrong-key" }),
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(wrong.status).toBe(401);
  });

  it("rejects non-POST methods with 405 and Allow: POST", async () => {
    const app = createMcpHttpRoutes({
      apiBaseUrl: mockApiBaseUrl,
      auth: { serviceKey: SERVICE_KEY },
    });

    for (const method of ["GET", "DELETE"]) {
      const resp = await app.request("/mcp", {
        method,
        headers: mcpHeaders(),
      });
      expect(resp.status).toBe(405);
      expect(resp.headers.get("allow")).toBe("POST");
    }
  });

  it("rejects requests without x-tdai-service-id with 400", async () => {
    const app = createMcpHttpRoutes({
      apiBaseUrl: mockApiBaseUrl,
      auth: { serviceKey: SERVICE_KEY },
    });

    const resp = await app.request("/mcp", {
      method: "POST",
      headers: mcpHeaders({ "x-tdai-service-id": "   " }),
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(resp.status).toBe(400);
  });

  it("supports initialize and lists all 12 knowledge MCP tools", async () => {
    const app = createMcpHttpRoutes({
      apiBaseUrl: mockApiBaseUrl,
      auth: { serviceKey: SERVICE_KEY },
    });

    const initResp = await app.request("/mcp", {
      method: "POST",
      headers: mcpHeaders(),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "test-client", version: "1.0.0" },
        },
      }),
    });
    expect(initResp.status).toBe(200);
    const initJson = (await initResp.json()) as {
      result?: { serverInfo?: { name: string }; capabilities?: { tools?: object } };
    };
    expect(initJson.result?.serverInfo?.name).toBe("knowledge-mcp");
    expect(initJson.result?.capabilities?.tools).toBeDefined();

    const listResp = await app.request("/mcp", {
      method: "POST",
      headers: mcpHeaders(),
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    expect(listResp.status).toBe(200);
    const listJson = (await listResp.json()) as {
      result?: { tools: Array<{ name: string }> };
    };
    const names = listJson.result?.tools.map((t) => t.name) ?? [];
    expect(names).toHaveLength(12);
    expect(names).toEqual(MCP_TOOLS.map((t) => t.name));
  });

  it("forwards tools/call with bearer auth and isolates concurrent tenants", async () => {
    const app = createMcpHttpRoutes({
      apiBaseUrl: mockApiBaseUrl,
      auth: { serviceKey: SERVICE_KEY },
    });

    const [respA, respB] = await Promise.all([
      app.request("/mcp", {
        method: "POST",
        headers: mcpHeaders({ "x-tdai-service-id": "tenant-alpha" }),
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 10,
          method: "tools/call",
          params: {
            name: "wiki_search",
            arguments: { wiki_id: "wiki-1", query: "alpha-query" },
          },
        }),
      }),
      app.request("/mcp", {
        method: "POST",
        headers: mcpHeaders({ "x-tdai-service-id": "tenant-beta" }),
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 11,
          method: "tools/call",
          params: {
            name: "code_search",
            arguments: { code_graph_id: "cg-1", query: "betaSymbol" },
          },
        }),
      }),
    ]);

    expect(respA.status).toBe(200);
    expect(respB.status).toBe(200);

    const jsonA = (await respA.json()) as { result?: { content: Array<{ text: string }>; isError: boolean } };
    const jsonB = (await respB.json()) as { result?: { content: Array<{ text: string }>; isError: boolean } };

    expect(jsonA.result?.isError).toBe(false);
    expect(jsonA.result?.content[0].text).toContain("tenant-alpha");
    expect(jsonA.result?.content[0].text).toContain("alpha-query");

    expect(jsonB.result?.isError).toBe(false);
    expect(jsonB.result?.content[0].text).toBe("results for tenant-beta:betaSymbol");

    expect(receivedCalls).toHaveLength(2);
    const wikiCall = receivedCalls.find((c) => c.path === "/v3/wiki/search");
    const codeCall = receivedCalls.find((c) => c.path === "/v3/code-graph/search");
    expect(wikiCall?.auth).toBe(`Bearer ${SERVICE_KEY}`);
    expect(wikiCall?.serviceId).toBe("tenant-alpha");
    expect(codeCall?.auth).toBe(`Bearer ${SERVICE_KEY}`);
    expect(codeCall?.serviceId).toBe("tenant-beta");
  });

  it("rejects wildcard and parameter segments in KNOWLEDGE_MCP_HTTP_PATH", () => {
    const prevPath = process.env.KNOWLEDGE_MCP_HTTP_PATH;
    try {
      for (const badPath of ["/*", "/mcp/:id", "/v1/*"]) {
        process.env.KNOWLEDGE_MCP_HTTP_PATH = badPath;
        expect(() => loadConfig()).toThrow(/KNOWLEDGE_MCP_HTTP_PATH/);
      }
    } finally {
      if (prevPath === undefined) delete process.env.KNOWLEDGE_MCP_HTTP_PATH;
      else process.env.KNOWLEDGE_MCP_HTTP_PATH = prevPath;
    }
  });

  it("returns 406 when Accept header omits text/event-stream", async () => {
    const app = createMcpHttpRoutes({
      apiBaseUrl: mockApiBaseUrl,
      auth: { serviceKey: SERVICE_KEY },
    });

    const resp = await app.request("/mcp", {
      method: "POST",
      headers: mcpHeaders({ Accept: "application/json" }),
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(resp.status).toBe(406);
  });

  it("returns 202 for notifications/initialized", async () => {
    const app = createMcpHttpRoutes({
      apiBaseUrl: mockApiBaseUrl,
      auth: { serviceKey: SERVICE_KEY },
    });

    const resp = await app.request("/mcp", {
      method: "POST",
      headers: mcpHeaders(),
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    expect(resp.status).toBe(202);
  });

  it("surfaces downstream API errors as HTTP 200 with isError: true", async () => {
    const app = createMcpHttpRoutes({
      apiBaseUrl: mockApiBaseUrl,
      auth: { serviceKey: SERVICE_KEY },
    });

    const resp = await app.request("/mcp", {
      method: "POST",
      headers: mcpHeaders({ "x-tdai-service-id": "tenant-err" }),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 20,
        method: "tools/call",
        params: {
          name: "wiki_search",
          arguments: { wiki_id: "wiki-1", query: "trigger-upstream-error" },
        },
      }),
    });
    expect(resp.status).toBe(200);
    const json = (await resp.json()) as {
      result?: { content: Array<{ text: string }>; isError: boolean };
    };
    expect(json.result?.isError).toBe(true);
    expect(json.result?.content[0].text).toContain("upstream boom");
  });

  it("works behind global accessLog middleware (reproduces createApp body consumption)", async () => {
    const app = new Hono();
    app.use("*", accessLog());
    app.route(
      "/",
      createMcpHttpRoutes({
        apiBaseUrl: mockApiBaseUrl,
        auth: { serviceKey: SERVICE_KEY },
      }),
    );

    const resp = await app.request("/mcp", {
      method: "POST",
      headers: mcpHeaders({ "x-tdai-service-id": "tenant-logged" }),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 30,
        method: "tools/list",
        params: {},
      }),
    });
    expect(resp.status).toBe(200);
    const json = (await resp.json()) as { result?: { tools: Array<{ name: string }> } };
    expect(json.result?.tools).toHaveLength(12);
  });

  it("rejects invalid x-tdai-service-id values with 400", async () => {
    const app = createMcpHttpRoutes({
      apiBaseUrl: mockApiBaseUrl,
      auth: { serviceKey: SERVICE_KEY },
    });

    for (const bad of ["../evil", "tenant with space", "bad/id"]) {
      const resp = await app.request("/mcp", {
        method: "POST",
        headers: mcpHeaders({ "x-tdai-service-id": bad }),
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      });
      expect(resp.status).toBe(400);
    }
  });

  it("falls back to /mcp for slash-only KNOWLEDGE_MCP_HTTP_PATH values", () => {
    const prevPath = process.env.KNOWLEDGE_MCP_HTTP_PATH;
    try {
      for (const slashOnly of ["/", "///", "  ///  "]) {
        process.env.KNOWLEDGE_MCP_HTTP_PATH = slashOnly;
        expect(loadConfig().mcp.path).toBe("/mcp");
      }
    } finally {
      if (prevPath === undefined) delete process.env.KNOWLEDGE_MCP_HTTP_PATH;
      else process.env.KNOWLEDGE_MCP_HTTP_PATH = prevPath;
    }
  });
});
