import { Hono } from "hono";
import type { Handler } from "hono";
import { describe, expect, it } from "vitest";
import { createSessionForceArchiveHandler } from "../routes/session-force-archive.js";
import { createSessionRefreshHandler } from "../routes/session-refresh.js";
import type { ProxyConfig } from "../types.js";

const ADMIN_KEY = "test-admin-key";

type HandlerFactory = (config: ProxyConfig) => Handler;

function createApp(factory: HandlerFactory, adminKey = ADMIN_KEY): Hono {
  const config = { admin: { apiKey: adminKey } } as unknown as ProxyConfig;
  const app = new Hono();
  app.post("/session", factory(config));
  return app;
}

async function call(app: Hono, headers: Record<string, string> = {}): Promise<Response> {
  return app.request("/session", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: "{",
  });
}

describe.each([
  ["refresh-cache", createSessionRefreshHandler],
  ["force-archive-skill", createSessionForceArchiveHandler],
] as const)("%s admin auth", (_name, factory) => {
  it("rejects requests without a Bearer token", async () => {
    const res = await call(createApp(factory));
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ code: 401 });
  });

  it("rejects requests with an invalid Bearer token", async () => {
    const res = await call(createApp(factory), { authorization: "Bearer wrong-key" });
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ code: 401 });
  });

  it("lets an authenticated request reach the handler", async () => {
    const res = await call(createApp(factory), { authorization: `Bearer ${ADMIN_KEY}` });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 40001 });
  });

  it("stays public when admin.apiKey is not configured", async () => {
    const res = await call(createApp(factory, ""));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 40001 });
  });
});
