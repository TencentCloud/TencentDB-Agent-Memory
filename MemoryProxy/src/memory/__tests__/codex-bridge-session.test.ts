import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";

import { createMemoryBridgeHandler } from "../memory-bridge.js";
import { __resetSessionStoreForTests, getSessionStore } from "../../session/store.js";
import type { SessionInitState } from "../../session/types.js";
import type { ProxyConfig } from "../../types.js";
import { createSkillBridgeHandler } from "../../skill/skill-bridge.js";

vi.mock("../../db/sessionRepo.js", () => ({
  getSessionRepo: () => undefined,
}));

const CONVERSATION_ID = "codex-session-001";
const SESSION_KEY = `codex:${CONVERSATION_ID}`;

const config = {
  coreSkill: {
    endpoint: "http://memory-core.test:8420",
    serviceId: "space-test",
    serviceToken: "service-token",
    timeoutMs: 1_000,
  },
  tdai: {
    endpoint: "http://memory-core.test:8420",
    apiKey: "test-key",
    serviceId: "space-test",
    memory: { timeoutMs: 1_000 },
  },
  redis: {
    enabled: false,
  },
  storage: {
    enabled: false,
  },
  skillRuntime: {
    allowLlmWrite: false,
  },
} as unknown as ProxyConfig;

function initializedCodexState(): SessionInitState {
  return {
    status: "initialized",
    keyId: SESSION_KEY,
    startedAt: Date.now(),
    attemptCount: 1,
    sessionInfo: {
      session_id: CONVERSATION_ID,
      team_id: "team-test",
      agent_id: "agent-test",
      user_id: "user-test",
      space_id: "space-test",
    },
  };
}

function okFetcher() {
  return vi.fn(async (
    _input: Parameters<typeof fetch>[0],
    _init?: Parameters<typeof fetch>[1],
  ) => new Response(
    JSON.stringify({ code: 0, message: "ok", data: { items: [] } }),
    { status: 200, headers: { "content-type": "application/json" } },
  ));
}

async function seedCodexSession(): Promise<void> {
  await getSessionStore().set(SESSION_KEY, initializedCodexState());
}

beforeEach(() => {
  __resetSessionStoreForTests();
});

afterEach(() => {
  vi.unstubAllGlobals();
  __resetSessionStoreForTests();
});

describe.each([
  { bridge: "memory", path: "/memory-bridge/v3/atomic/search", handler: createMemoryBridgeHandler, body: { query: "needle" } },
  { bridge: "skill", path: "/skill-bridge/v3/skill/get", handler: createSkillBridgeHandler, body: { skill_id: "skill-test" } },
])("Codex-prefixed sessions on the $bridge bridge", ({ path, handler, body }) => {
  async function request(enabled: boolean) {
    await seedCodexSession();
    // The team switch uses global fetch. The injected fetcher only handles the bridge request.
    const configFetch = vi.fn<typeof fetch>().mockResolvedValue(Response.json({
      code: 0,
      data: { items: [{ param_name: "enabled", effective_value: enabled ? "1" : "0" }] },
    }));
    vi.stubGlobal("fetch", configFetch);
    const fetcher = okFetcher();
    const app = new Hono();
    app.post(path, handler(config, { fetcher }));

    const response = await app.request(path, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-conversation-id": CONVERSATION_ID,
        "x-tdai-service-id": "space-test",
      },
      body: JSON.stringify(body),
    });

    expect(configFetch).toHaveBeenCalledWith(
      "http://memory-core.test:8420/v3/meta/config/user/get",
      expect.objectContaining({ method: "POST" }),
    );
    expect(JSON.parse(String(configFetch.mock.calls[0][1]?.body))).toMatchObject({
      user_id: "user-test", module: "team_memory", param_name: "enabled",
    });
    return { response, fetcher };
  }

  it("resolves a bare Codex conversation id and forwards the bound identity", async () => {
    const { response, fetcher } = await request(true);
    expect(response.status).toBe(200);
    expect(fetcher).toHaveBeenCalledOnce();
    expect(JSON.parse(String(fetcher.mock.calls[0][1]?.body))).toMatchObject({
      ...body,
      user_id: "user-test",
      team_id: "team-test",
      agent_id: "agent-test",
    });
  });

  it("does not forward the request when team memory is disabled", async () => {
    const { response, fetcher } = await request(false);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ code: 50301 });
    expect(fetcher).not.toHaveBeenCalled();
  });
});
