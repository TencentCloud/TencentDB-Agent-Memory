import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../../../config.js";
import { __resetInjectionPipelineForTests, getInjectionPipeline } from "../../../injection/index.js";
import { HookRegistryImpl } from "../../../injection/registry.js";
import { HOOK_PRIORITY, type InjectionHook } from "../../../injection/types.js";
import { getSessionStore } from "../../../session/store.js";
import type { SessionInitState } from "../../../session/index.js";
import type { ProxyConfig } from "../../../types.js";
import { runOpenaiChatPipeline } from "../openai-chat.js";

interface CapturedRequest {
  path: string;
  body: Record<string, unknown>;
}

let upstreamServer: Server;
let upstreamUrl = "";
const captured: CapturedRequest[] = [];

beforeAll(async () => {
  upstreamServer = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        // Keep empty body for malformed requests.
      }
      captured.push({ path: req.url ?? "", body });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        id: "chatcmpl-1",
        object: "chat.completion",
        choices: [{
          index: 0,
          message: { role: "assistant", content: "ok" },
          finish_reason: "stop",
        }],
      }));
    });
  });
  await new Promise<void>((resolve) => upstreamServer.listen(0, "127.0.0.1", resolve));
  const address = upstreamServer.address() as AddressInfo;
  upstreamUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => upstreamServer.close(() => resolve()));
});

beforeEach(() => {
  captured.length = 0;
  __resetInjectionPipelineForTests();
});

function buildConfig(overrides: Partial<ProxyConfig> = {}): ProxyConfig {
  return {
    ...DEFAULT_CONFIG,
    upstream: { ...DEFAULT_CONFIG.upstream, url: upstreamUrl },
    coreSkill: { ...DEFAULT_CONFIG.coreSkill, endpoint: "http://127.0.0.1:1", timeoutMs: 200 },
    tdai: { ...DEFAULT_CONFIG.tdai, endpoint: "http://127.0.0.1:1" },
    injection: { ...DEFAULT_CONFIG.injection, enabled: true, injectors: ["tdai-memory"] },
    storage: { ...DEFAULT_CONFIG.storage, enabled: true, backend: "memory" },
    costGuard: { ...DEFAULT_CONFIG.costGuard, markerOptIn: true },
    sessionInit: { ...DEFAULT_CONFIG.sessionInit, enabled: true },
    log: { ...DEFAULT_CONFIG.log, file: "" },
    ...overrides,
  };
}

function installGuardHook(config: ProxyConfig): { calls: () => number } {
  const pipeline = getInjectionPipeline(config);
  const registry = (pipeline as unknown as { registry: HookRegistryImpl }).registry;
  let calls = 0;
  const hook: InjectionHook = {
    id: "skip-guard-hook",
    point: "tools.append",
    priority: HOOK_PRIORITY.MEMORY,
    description: "counts whether injection ran on a skip path",
    execute: () => {
      calls += 1;
      return [{
        type: "custom",
        content: "should not be injected",
        metadata: { tool_name: "should_not_exist" },
      }];
    },
  };
  registry.register(hook);
  return { calls: () => calls };
}

async function withCapturedLogs<T>(fn: () => Promise<T>): Promise<{ result: T; logs: string[] }> {
  const logs: string[] = [];
  const originalLog = console.log;
  const originalWarn = console.warn;
  const originalError = console.error;
  const capture = (...args: unknown[]) => {
    logs.push(args.map((arg) => (typeof arg === "string" ? arg : String(arg))).join(" "));
  };
  console.log = capture;
  console.warn = capture;
  console.error = capture;
  try {
    return { result: await fn(), logs };
  } finally {
    console.log = originalLog;
    console.warn = originalWarn;
    console.error = originalError;
  }
}

async function postChatCompletions(
  config: ProxyConfig,
  path: string,
  body: Record<string, unknown>,
  sessionKey: string,
  extraHeaders: Record<string, string> = {},
): Promise<Response> {
  const app = new Hono();
  app.post("*", (c) => runOpenaiChatPipeline(c, config));
  return await app.request(`http://proxy.local${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-conversation-id": sessionKey,
      "x-session-id": sessionKey,
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  });
}

describe("OpenAI chat runner Responses skip paths", () => {
  it("normalizes Responses tools and drops messages after dsh headless bypass", async () => {
    const config = buildConfig();
    const hook = installGuardHook(config);
    const sessionKey = "conv-dsh-headless";
    const body: Record<string, unknown> = {
      model: "deepseek-chat",
      input: [{ role: "user", content: "hello" }],
      stream: false,
      max_output_tokens: 128,
      tools: [
        { type: "function", function: { name: "", description: "empty", parameters: {} } },
        { type: "function", function: { name: "   ", description: "spaces", parameters: {} } },
        {
          type: "function",
          function: {
            name: "read_file",
            description: "read a file",
            parameters: { type: "object", properties: {} },
            strict: true,
          },
        },
        { type: "web_search_preview" },
      ],
    };

    const { result: resp, logs } = await withCapturedLogs(() =>
      postChatCompletions(config, "/dsh/space-1/v1/responses", body, sessionKey),
    );

    expect(resp.status).toBe(200);
    expect(hook.calls()).toBe(0);
    expect(logs.some((line) =>
      line.includes("[request-classify]")
      && line.includes("dsh headless/no-preset")
      && line.includes("bypass session-init, direct passthrough"),
    )).toBe(true);

    const forwarded = captured[captured.length - 1];
    expect(forwarded.path).toContain("/responses");
    expect("messages" in forwarded.body).toBe(false);
    expect(forwarded.body.model).toBe("deepseek-chat");
    expect(forwarded.body.input).toEqual([{ role: "user", content: "hello" }]);
    expect(forwarded.body.stream).toBe(false);
    expect(forwarded.body.max_output_tokens).toBe(128);
    expect(forwarded.body.tools).toEqual([
      {
        type: "function",
        name: "read_file",
        description: "read a file",
        parameters: { type: "object", properties: {} },
        strict: true,
      },
      { type: "web_search_preview" },
    ]);
  });

  it("normalizes Responses tools and drops session-init writeback messages after bypass recovery", async () => {
    const config = buildConfig();
    const hook = installGuardHook(config);
    const sessionKey = "conv-dsh-bypass";
    const store = getSessionStore();
    await store.set(`dsh:${sessionKey}`, {
      status: "initialized",
      keyId: sessionKey,
      startedAt: Date.now(),
      attemptCount: 0,
      userId: "user-bypass",
      bypassed: true,
      sessionInfo: null,
      agentDetail: null,
      taskDetail: null,
    } as SessionInitState);

    const body: Record<string, unknown> = {
      model: "deepseek-chat",
      input: [{ role: "user", content: "hello" }],
      stream: false,
      max_output_tokens: 64,
      tools: [
        {
          type: "function",
          function: {
            name: "ask_user_question",
            description: "ask",
            parameters: { type: "object", properties: {} },
          },
        },
        { type: "function", function: { name: "  ", description: "blank", parameters: {} } },
        {
          type: "function",
          function: {
            name: "ping",
            description: "",
            parameters: {},
            strict: true,
          },
        },
      ],
    };

    const { result: resp, logs } = await withCapturedLogs(() =>
      postChatCompletions(config, "/dsh/space-1/v1/responses", body, sessionKey),
    );

    expect(resp.status).toBe(200);
    expect(hook.calls()).toBe(0);
    expect(logs.some((line) =>
      line.includes(`[session-init] session=${sessionKey} bypassed → skipping injection`),
    )).toBe(true);

    const forwarded = captured[captured.length - 1];
    expect(forwarded.path).toContain("/responses");
    expect("messages" in forwarded.body).toBe(false);
    expect(forwarded.body.model).toBe("deepseek-chat");
    expect(forwarded.body.input).toEqual([{ role: "user", content: "hello" }]);
    expect(forwarded.body.stream).toBe(false);
    expect(forwarded.body.max_output_tokens).toBe(64);
    expect(forwarded.body.tools).toEqual([
      {
        type: "function",
        name: "ask_user_question",
        description: "ask",
        parameters: { type: "object", properties: {} },
      },
      { type: "function", name: "ping", description: "", parameters: {}, strict: true },
    ]);
  });

  it("normalizes /responses/compact bodies while dropping messages and flattening tools", async () => {
    const config = buildConfig();
    const hook = installGuardHook(config);
    const sessionKey = "conv-dsh-compact-responses";
    const body: Record<string, unknown> = {
      model: "deepseek-chat",
      input: [{ role: "user", content: "compact me" }],
      messages: [{ role: "user", content: "stale chat writeback" }],
      stream: false,
      max_output_tokens: 128,
      tools: [
        { type: "function", function: { name: "", description: "empty", parameters: {} } },
        { type: "function", function: { name: "   ", description: "spaces", parameters: {} } },
        {
          type: "function",
          function: {
            name: "read_file",
            description: "read a file",
            parameters: { type: "object", properties: {} },
            strict: true,
          },
        },
        { type: "web_search_preview" },
      ],
    };

    const { result: resp } = await withCapturedLogs(() =>
      postChatCompletions(config, "/dsh/space-1/v1/responses/compact", body, sessionKey),
    );

    expect(resp.status).toBe(200);
    expect(hook.calls()).toBe(0);

    const forwarded = captured[captured.length - 1];
    expect(forwarded.path).toContain("/responses/compact");
    expect("messages" in forwarded.body).toBe(false);
    expect(forwarded.body.model).toBe("deepseek-chat");
    expect(forwarded.body.input).toEqual([{ role: "user", content: "compact me" }]);
    expect(forwarded.body.stream).toBe(false);
    expect(forwarded.body.max_output_tokens).toBe(128);
    expect(forwarded.body.tools).toEqual([
      {
        type: "function",
        name: "read_file",
        description: "read a file",
        parameters: { type: "object", properties: {} },
        strict: true,
      },
      { type: "web_search_preview" },
    ]);
  });

  it("keeps aux dsh Chat compaction requests passthrough unchanged", async () => {
    const config = buildConfig();
    const hook = installGuardHook(config);
    const sessionKey = "conv-dsh-compact-chat";
    const body: Record<string, unknown> = {
      model: "deepseek-chat",
      messages: [{ role: "user", content: "hello" }],
      tools: [
        { type: "function", function: { name: "", description: "empty", parameters: {} } },
        {
          type: "function",
          function: { name: "read_file", description: "read", parameters: {}, strict: true },
        },
      ],
    };

    const { result: resp } = await withCapturedLogs(() =>
      postChatCompletions(config, "/dsh/space-1/v1/chat/completions", body, sessionKey, {
        "x-deepseek-harness-compact": "1",
      }),
    );

    expect(resp.status).toBe(200);
    expect(hook.calls()).toBe(0);

    const forwarded = captured[captured.length - 1];
    expect(forwarded.path).toContain("/chat/completions");
    expect(forwarded.body.messages).toEqual(body.messages);
    expect(forwarded.body.tools).toEqual(body.tools);
  });

  it("still normalizes and preserves request fields when injectors=[] triggers the skip gate", async () => {
    const config = buildConfig({
      injection: { ...DEFAULT_CONFIG.injection, enabled: true, injectors: [] },
      sessionInit: { ...DEFAULT_CONFIG.sessionInit, enabled: false },
    });
    const hook = installGuardHook(config);
    const sessionKey = "conv-empty-injectors";
    const body: Record<string, unknown> = {
      model: "deepseek-chat",
      input: [{ role: "user", content: "hello" }],
      stream: false,
      temperature: 0.2,
      max_output_tokens: 32,
      tools: [
        {
          type: "function",
          function: { name: "ask_user_question", description: "ask", parameters: {} },
        },
        { type: "function", function: { name: "   ", description: "blank", parameters: {} } },
        { type: "function", function: { name: "ping", description: "ping", parameters: {} } },
      ],
    };

    const { result: resp } = await withCapturedLogs(() =>
      postChatCompletions(config, "/dsh/space-1/v1/responses", body, sessionKey),
    );

    expect(resp.status).toBe(200);
    expect(hook.calls()).toBe(0);

    const forwarded = captured[captured.length - 1];
    expect("messages" in forwarded.body).toBe(false);
    expect(forwarded.body.model).toBe("deepseek-chat");
    expect(forwarded.body.input).toEqual([{ role: "user", content: "hello" }]);
    expect(forwarded.body.stream).toBe(false);
    expect(forwarded.body.temperature).toBe(0.2);
    expect(forwarded.body.max_output_tokens).toBe(32);
    expect(forwarded.body.tools).toEqual([
      { type: "function", name: "ask_user_question", description: "ask", parameters: {} },
      { type: "function", name: "ping", description: "ping", parameters: {} },
    ]);
  });
});
