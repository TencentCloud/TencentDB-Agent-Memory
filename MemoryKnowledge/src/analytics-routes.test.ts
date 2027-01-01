import { describe, expect, it } from "vitest";

import { createAnalyticsRoutes } from "./analytics-routes.js";

describe("analytics tool-calls endpoint filter", () => {
  it("escapes LIKE wildcards in executed_endpoint", async () => {
    const sqls: string[] = [];
    const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
      sqls.push(String(init?.body ?? ""));
      return new Response(JSON.stringify({ data: [{ total: 0 }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const app = createAnalyticsRoutes(
      {
        clickhouse: {
          enabled: true,
          url: "http://clickhouse.local:8123",
          database: "db",
          table: "tool_call_logs",
          user: "",
          password: "",
          flushIntervalMs: 1000,
          flushThreshold: 1000,
          ttlDays: 7,
          requestTimeoutMs: 1000,
        },
      },
      fetchImpl,
    );

    const response = await app.request("/tool-calls/list", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-tdai-service-id": "svc",
      },
      body: JSON.stringify({ executed_endpoint: "chat_memory%" }),
    });

    expect(response.status).toBe(200);
    expect(sqls.join("\n")).toContain(String.raw`executed_endpoint LIKE '%chat\\_memory\\%%'`);
  });
});
