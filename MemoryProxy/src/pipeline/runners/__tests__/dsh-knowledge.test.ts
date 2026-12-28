import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";

import { initAuth } from "../../../auth.js";
import { DEFAULT_CONFIG } from "../../../config.js";
import { __resetHookCacheRepoForTests } from "../../../db/hookCacheRepo.js";
import { __resetSessionRepoForTests } from "../../../db/sessionRepo.js";
import { __resetInjectionPipelineForTests, getInjectionPipeline } from "../../../injection/index.js";
import { setCoreKnowledgeClient } from "../../../knowledge/core-client.js";
import { setCoreSkillClient } from "../../../skill/core-client.js";
// Load the runner's session entry before a timed request installs its fetch stub.
import { getSessionStore } from "../../../session/index.js";
import { __resetSessionStoreForTests } from "../../../session/store.js";
import { __resetProxyStorageForTests } from "../../../storage/factory.js";
import { runOpenaiChatPipeline } from "../openai-chat.js";

const path = "/dsh/default/chat/completions";
const sessionId = "session-wiki";
const wiki = { knowledge_id: "wiki-12345678", type: "wiki", name: "Handbook", service_url: "https://wiki.test/v3" };

describe("DSH session handling through OpenAI chat completions", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    initAuth(DEFAULT_CONFIG.auth);
    setCoreKnowledgeClient(null);
    setCoreSkillClient(null);
    __resetInjectionPipelineForTests();
    __resetSessionStoreForTests();
    __resetSessionRepoForTests();
    __resetHookCacheRepoForTests();
    __resetProxyStorageForTests();
  });

  async function chat({
    tools, bound, granted = true, message = "Look up the handbook", stream = false,
  }: { tools: string[]; bound: boolean; granted?: boolean; message?: string; stream?: boolean }) {
    const config = structuredClone(DEFAULT_CONFIG);
    config.upstream.url = "https://model.test";
    config.sessionInit.enabled = true;
    config.storage.enabled = true;
    config.storage.backend = "memory";
    config.injection.enabled = true;
    config.injection.externalGatewayUrl = "https://proxy.test";
    config.knowledge.enabled = true;
    config.knowledge.serviceToken = "test-service";
    config.extraction.enabled = false;
    initAuth({ enabled: true, url: "https://core.test", timeoutMs: 1000 });
    getInjectionPipeline(config); // Initialize in-memory storage before seeding the session.
    if (bound) {
      const keyId = `dsh:${sessionId}`;
      const store = getSessionStore();
      store.bind(keyId, { userId: "user-1", agentSource: "dsh", sessionId, spaceId: "default" });
      await store.set(keyId, {
        keyId, status: "initialized", startedAt: Date.now(), attemptCount: 0,
        sessionInfo: {
          session_id: sessionId, user_id: "user-1", team_id: "team-1",
          agent_id: "agent-1", task_id: "default", identity_verified: true,
        },
      });
    }

    // Stub only the remote services. Capture the actual request sent to the model.
    const assetRequests: unknown[] = [];
    const knowledgeRequests: unknown[] = [];
    const prompts: string[] = [];
    const unexpected: string[] = [];
    const ok = (data: unknown) => Response.json({ code: 0, data });
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      if (url.endsWith("/auth/verify")) return ok({ valid: true, user: { user_id: "user-1" } });
      if (url.endsWith("/instance-upstream/list") || url.endsWith("/config/user/get")) {
        return ok({ items: [] });
      }
      if (url.endsWith("/agent-fixed-asset/list-with-detail")) {
        assetRequests.push({ ...body, userKey: new Headers(init.headers).get("x-tdai-user-key") });
        const asset = { asset_id: wiki.knowledge_id, asset_type: "llm_wiki", status: "ready" };
        return ok({ items: granted ? [asset] : [] });
      }
      if (bound && url.endsWith("/skill/listing")) return ok({ mode: "full", listing: "", hits: [] });
      if (url.endsWith("/knowledge/list")) {
        knowledgeRequests.push(body);
        return ok({ items: [wiki] });
      }
      if (url.endsWith("/chat/completions")) {
        prompts.push(body.messages.find((m: { role: string }) => m.role === "system")?.content ?? "");
        return Response.json({ choices: [{ message: { role: "assistant", content: "ok" } }] });
      }
      unexpected.push(url);
      return new Response(null, { status: 404 });
    });

    const app = new Hono();
    app.post(path, c => runOpenaiChatPipeline(c, config));
    const response = await app.request(path, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer test-user-key",
        "x-deepseek-harness-session-id": sessionId,
        "x-team-id": "team-1", "x-agent-id": "agent-1", "x-task-id": "default",
      },
      body: JSON.stringify({
        model: "test-model", stream,
        messages: [{ role: "system", content: "DSH" }, { role: "user", content: message }],
        tools: tools.map(name => ({ type: "function", function: { name } })),
      }),
    });

    expect(response.status).toBe(200);
    expect(unexpected).toEqual([]);
    return { response, prompts, assetRequests, knowledgeRequests };
  }

  it.each([
    { scenario: "native tools without a form", tools: ["bash"], bound: true, granted: true },
    { scenario: "PTC", tools: ["run_code"], bound: true, granted: true },
    { scenario: "interactive", tools: ["bash", "ask_user_question"], bound: true, granted: true },
    { scenario: "PTC without a binding", tools: ["run_code"], bound: false, granted: true },
    { scenario: "headers without a binding", tools: ["bash"], bound: false, granted: true },
    { scenario: "bound agent without a Wiki", tools: ["bash"], bound: true, granted: false },
  ])("$scenario", async ({ tools, bound, granted }) => {
    const { prompts, assetRequests, knowledgeRequests } = await chat({ tools, bound, granted });
    expect(prompts).toHaveLength(1);
    if (bound) {
      expect(prompts[0]).toContain("<skill_tools>");
      expect(prompts[0]).toContain(`x-conversation-id: ${sessionId}`);
      expect(prompts[0]).toContain("x-tdai-service-id: default");
    } else {
      expect(prompts[0]).toBe("DSH");
    }
    if (bound && granted) {
      expect(prompts[0]).toContain("<knowledge_tools>");
      expect(prompts[0]).toContain(`<knowledge type="wiki" id="${wiki.knowledge_id}"`);
      expect(prompts[0]).toContain(wiki.service_url);
      expect(knowledgeRequests).toEqual([{ team_id: "team-1", knowledge_ids: [wiki.knowledge_id] }]);
    } else {
      expect(prompts[0]).not.toContain("<knowledge_tools>");
      expect(knowledgeRequests).toEqual([]);
    }
    expect(assetRequests).toEqual(bound ? [
      expect.objectContaining({ agent_id: "agent-1", userKey: "test-user-key", apply_visibility_filter: true }),
    ] : []);
  });

  it.each([false, true])("rejects no-form session reset locally (stream=%s)", async stream => {
    const { response, prompts } = await chat({ tools: ["run_code"], bound: true, message: "mem:session-reset", stream });
    const text = await response.text();
    expect(prompts).toEqual([]);
    expect(response.headers.get("content-type")).toContain(stream ? "text/event-stream" : "application/json");
    expect(text).toContain("mem:session-reset 不支持 dsh");
    expect(getSessionStore().get(`dsh:${sessionId}`)?.sessionInfo?.agent_id).toBe("agent-1");
  });
});
