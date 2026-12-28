import type { Context } from "hono";
import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../../../config.js";
import { stageInjectionRunner } from "../../../pipeline/stages/injection-runner.js";
import { stageResolveTargetFull } from "../../../pipeline/stages/resolve-target-full.js";
import { WHITELIST_ENDPOINTS } from "../../../routes/whitelist.js";
import { InjectionPipeline } from "../../pipeline.js";
import { HookRegistryImpl } from "../../registry.js";
import { HOOK_PRIORITY, type AgentContextMetadata } from "../../types.js";
import type { ProtocolAdapter } from "../interface.js";
import { OpenAIAdapter } from "../openai.js";

function metadata(
  requestPath: string,
  options: {
    protocol?: "openai" | "anthropic";
    agentSource?: string;
    openaiWireFormat?: "chat" | "responses";
  } = {},
): AgentContextMetadata {
  return {
    protocol: options.protocol ?? "openai",
    traceId: "trace-1",
    keyId: "key-1",
    modelId: "deepseek-chat",
    stream: false,
    agentSource: options.agentSource ?? "dsh",
    userId: "user-1",
    spaceId: "space-1",
    sessionKey: "session-1",
    requestPath,
    ...(options.openaiWireFormat ? { openaiWireFormat: options.openaiWireFormat } : {}),
  };
}

const injectionConfig = {
  ...DEFAULT_CONFIG,
  injection: { ...DEFAULT_CONFIG.injection, enabled: true, injectors: ["tdai-memory"] },
  storage: { ...DEFAULT_CONFIG.storage, enabled: true, backend: "memory" as const },
};

describe("OpenAIAdapter tool serialization", () => {
  it("serializes flat Responses tools, filters blank names, and preserves built-in tools and safe extras", () => {
    const adapter = new OpenAIAdapter();
    const parsed = adapter.parse(
      {
        model: "deepseek-chat",
        input: [{ role: "user", content: "hello" }],
        tools: [
          { type: "function", function: { name: "", description: "empty", parameters: {} } },
          { type: "function", function: { name: "   ", description: "spaces", parameters: {} } },
          {
            type: "function",
            function: {
              name: " read_file ",
              description: "read a file",
              parameters: { type: "object", properties: {} },
              strict: true,
            },
          },
          { type: "web_search_preview" },
        ],
      },
      metadata("/dsh/space-1/v1/responses", { openaiWireFormat: "responses" }),
    );

    const out = adapter.serialize(parsed);
    expect(out.tools).toEqual([
      {
        type: "function",
        name: "read_file",
        description: "read a file",
        parameters: { type: "object", properties: {} },
        strict: true,
      },
      { type: "web_search_preview" },
    ]);
    expect((out.tools as Record<string, unknown>[]).every((t) => !("function" in t))).toBe(true);
  });

  it("never emits messages on Responses wire format even when the context carries messages and hooks append", () => {
    const adapter = new OpenAIAdapter();
    const wire = metadata("/dsh/space-1/v1/responses", { openaiWireFormat: "responses" });
    const parsed = adapter.parse(
      {
        model: "deepseek-chat",
        input: [{ role: "user", content: "hello" }],
        messages: [{ role: "user", content: "session-init writeback" }],
        tools: [
          { type: "function", function: { name: "   ", description: "blank", parameters: {} } },
          { type: "function", function: { name: "ping", description: "", parameters: {}, strict: true } },
          { type: "web_search_preview" },
        ],
      },
      wire,
    );

    const out = adapter.serialize(parsed);
    expect("messages" in out).toBe(false);
    expect(out.input).toEqual([{ role: "user", content: "hello" }]);
    expect(out.tools).toEqual([
      { type: "function", name: "ping", description: "", parameters: {}, strict: true },
      { type: "web_search_preview" },
    ]);

    parsed.messages.push({ role: "user", blocks: [{ type: "text", content: "hook appended" }] });
    const afterHook = adapter.serialize(parsed);
    expect("messages" in afterHook).toBe(false);
    expect(afterHook.input).toEqual([{ role: "user", content: "hello" }]);
    expect(afterHook.tools).toEqual(out.tools);

    const inputOnly = adapter.parse(
      { model: "deepseek-chat", input: [{ role: "user", content: "hello" }] },
      wire,
    );
    inputOnly.messages.push({ role: "user", blocks: [{ type: "text", content: "hook appended" }] });
    expect("messages" in adapter.serialize(inputOnly)).toBe(false);
  });

  it("keeps default and explicit Chat Completions messages semantics with nested tools and strict", () => {
    const adapter = new OpenAIAdapter();
    const chatBody = {
      model: "deepseek-chat",
      messages: [{ role: "user", content: "hello" }],
      tools: [
        { type: "function", function: { name: "", description: "empty", parameters: {} } },
        {
          type: "function",
          function: {
            name: "read_file",
            description: "read a file",
            parameters: { type: "object", properties: {} },
            strict: true,
          },
        },
      ],
    };
    const expectedTools = [
      {
        type: "function",
        function: {
          name: "read_file",
          description: "read a file",
          parameters: { type: "object", properties: {} },
          strict: true,
        },
      },
    ];

    // Default stays Chat even when requestPath happens to be a Responses path.
    const defaultOut = adapter.serialize(
      adapter.parse(chatBody, metadata("/dsh/space-1/v1/responses")),
    );
    expect(defaultOut.messages).toEqual([{ role: "user", content: "hello" }]);
    expect(defaultOut.tools).toEqual(expectedTools);

    const explicitOut = adapter.serialize(
      adapter.parse(
        chatBody,
        metadata("/dsh/space-1/v1/chat/completions", { openaiWireFormat: "chat" }),
      ),
    );
    expect(explicitOut.messages).toEqual([{ role: "user", content: "hello" }]);
    expect(explicitOut.tools).toEqual(expectedTools);

    const emptyOut = adapter.serialize(
      adapter.parse(
        { model: "deepseek-chat", messages: [], tools: [] },
        metadata("/dsh/space-1/v1/chat/completions"),
      ),
    );
    expect(emptyOut.messages).toEqual([]);
  });

  it("collects extra fields safely without prototype pollution or dropping own keys", () => {
    const adapter = new OpenAIAdapter();
    const raw = JSON.parse(
      '{"type":"function","function":{"name":"ping","toString":"nested","constructor":"nested-ctor","prototype":"nested-proto"},"__proto__":{"polluted":true},"constructor":{"polluted":true}}',
    ) as Record<string, unknown>;
    const out = adapter.serialize(
      adapter.parse(
        { tools: [raw] },
        metadata("/dsh/space-1/v1/responses", { openaiWireFormat: "responses" }),
      ),
    );

    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.prototype).not.toHaveProperty("polluted");
    const tool = (out.tools as Record<string, unknown>[])[0];
    expect(Object.hasOwn(tool, "toString")).toBe(true);
    expect(tool.toString).toBe("nested");
    expect(Object.hasOwn(tool, "constructor")).toBe(false);
    expect(Object.hasOwn(tool, "prototype")).toBe(false);
    expect(Object.getPrototypeOf(tool)).toBe(Object.prototype);
    expect(JSON.parse(JSON.stringify(tool)).toString).toBe("nested");
  });

  it("keeps synthetic Chat body messages injected for Codex and WorkBuddy Responses requests", async () => {
    const registry = new HookRegistryImpl();
    registry.register({
      id: "test-tdai-injections",
      point: "system.suffix",
      priority: HOOK_PRIORITY.MEMORY,
      description: "test synthetic body injection",
      execute: () => [{ type: "text", content: "<tdai_injections>injected-memory</tdai_injections>" }],
    });
    const adapters = new Map<string, ProtocolAdapter>([["openai", new OpenAIAdapter()]]);
    const pipeline = new InjectionPipeline(registry, adapters);
    const cases = [
      ["codex", "/codex/space-1/v1/responses"],
      ["workbuddy", "/workbuddy/space-1/v1/responses"],
    ] as const;

    for (const [agentSource, requestPath] of cases) {
      const syntheticBody: Record<string, unknown> = {
        messages: [
          { role: "system", content: "" },
          { role: "user", content: "." },
        ],
        model: "deepseek-chat",
      };
      const injectedBody = await pipeline.process(
        syntheticBody,
        metadata(requestPath, { agentSource, openaiWireFormat: "chat" }),
      );
      const messages = injectedBody.messages as Array<Record<string, unknown>>;
      expect(Array.isArray(messages)).toBe(true);
      expect(messages).toHaveLength(2);
      expect(String(messages[0].content)).toContain("<tdai_injections>injected-memory</tdai_injections>");
      expect(messages[1].content).toBe(".");
    }
  });

  it("matches stageInjectionRunner wire format to resolve-target-full for every whitelist entry and agent prefix", async () => {
    const agentPrefixes = [
      "claude-code",
      "codebuddy",
      "codex",
      "cursor",
      "anthropic",
      "openai",
      "pi",
      "dsh",
    ];
    const config = {
      ...injectionConfig,
      costGuard: { ...DEFAULT_CONFIG.costGuard, markerOptIn: true },
    };

    for (const prefix of agentPrefixes) {
      for (const entry of WHITELIST_ENDPOINTS) {
        const path = `/${prefix}/space-1${entry.pathSuffix}`;
        const resolved = await stageResolveTargetFull({
          c: { req: { path } } as unknown as Context,
          config,
          protocol: "openai",
          agentFromPath: prefix,
          keyId: "key-1",
          sessionKey: "session-1",
          messages: [],
          hasTools: true,
          body: {},
          modelId: "deepseek-chat",
          headers: {},
          traceId: "trace-1",
          startTime: new Date().toISOString(),
          spaceId: "space-1",
        });
        expect(resolved.forwardEndpoint).toBe(entry.upstreamEndpoint);

        const injected = await stageInjectionRunner({
          skip: false,
          config,
          protocol: "openai",
          traceId: "trace-1",
          keyId: "key-1",
          modelId: "deepseek-chat",
          isStream: false,
          agentSource: prefix,
          userId: "user-1",
          spaceId: "space-1",
          sessionKey: "session-1",
          requestPath: path,
          sessionInfo: undefined,
          messages: [],
          body: {
            model: "deepseek-chat",
            messages: [],
            tools: [{ type: "function", function: { name: "ping", description: "", parameters: {} } }],
          },
        });
        const tools = injected.body.tools as Record<string, unknown>[];
        const isFlat = tools.length > 0 && !("function" in tools[0]);
        expect(isFlat).toBe(
          resolved.forwardEndpoint === "/responses"
          || resolved.forwardEndpoint === "/responses/compact",
        );
      }
    }
  });

  it("normalizes /responses/compact bodies on both inject and skip paths", async () => {
    const baseInput = {
      config: injectionConfig,
      protocol: "openai" as const,
      traceId: "trace-1",
      keyId: "key-1",
      modelId: "deepseek-chat",
      isStream: false,
      agentSource: "dsh",
      userId: "user-1",
      spaceId: "space-1",
      sessionKey: "session-1",
      requestPath: "/dsh/space-1/v1/responses/compact",
      sessionInfo: undefined,
    };
    const buildBody = (): Record<string, unknown> => ({
      model: "deepseek-chat",
      input: [{ role: "user", content: "compact me" }],
      messages: [{ role: "user", content: "session-init writeback" }],
      stream: false,
      max_output_tokens: 64,
      tools: [
        { type: "function", function: { name: "", description: "empty", parameters: {} } },
        { type: "function", function: { name: "   ", description: "spaces", parameters: {} } },
        {
          type: "function",
          function: { name: "read_file", description: "read", parameters: {}, strict: true },
        },
        { type: "web_search_preview" },
      ],
    });

    for (const skip of [false, true]) {
      const out = await stageInjectionRunner({
        ...baseInput,
        skip,
        body: buildBody(),
        messages: [{ role: "user", content: "session-init writeback" }],
      });
      expect("messages" in out.body).toBe(false);
      expect(out.body.model).toBe("deepseek-chat");
      expect(out.body.input).toEqual([{ role: "user", content: "compact me" }]);
      expect(out.body.stream).toBe(false);
      expect(out.body.max_output_tokens).toBe(64);
      expect(out.body.tools).toEqual([
        { type: "function", name: "read_file", description: "read", parameters: {}, strict: true },
        { type: "web_search_preview" },
      ]);
    }
  });

  it("keeps requestPath through stageInjectionRunner for Responses requests", async () => {
    const baseInput = {
      skip: false,
      config: injectionConfig,
      protocol: "openai" as const,
      traceId: "trace-1",
      keyId: "key-1",
      modelId: "deepseek-chat",
      isStream: false,
      agentSource: "dsh",
      userId: "user-1",
      spaceId: "e2e-space",
      sessionKey: "session-1",
      requestPath: "/dsh/e2e-space/v1/responses",
      sessionInfo: undefined,
    };

    const variant1 = await stageInjectionRunner({
      ...baseInput,
      body: {
        model: "deepseek-chat",
        input: [{ role: "user", content: "hello" }],
        tools: [
          { type: "function", function: { name: "  ", description: "blank", parameters: {} } },
          { type: "function", function: { name: "ping", description: "", parameters: {} } },
        ],
      },
      messages: [],
    });
    expect("messages" in variant1.body).toBe(false);
    expect(variant1.body.input).toEqual([{ role: "user", content: "hello" }]);
    expect(variant1.body.tools).toEqual([
      { type: "function", name: "ping", description: "", parameters: {} },
    ]);

    const variant2 = await stageInjectionRunner({
      ...baseInput,
      body: {
        model: "deepseek-chat",
        input: [{ role: "user", content: "hello" }],
        messages: [{ role: "user", content: "session-init writeback" }],
        tools: [
          { type: "function", function: { name: "  ", description: "blank", parameters: {} } },
          { type: "function", function: { name: "ping", description: "", parameters: {} } },
        ],
      },
      messages: [{ role: "user", content: "session-init writeback" }],
    });
    expect("messages" in variant2.body).toBe(false);
    expect(variant2.body.input).toEqual([{ role: "user", content: "hello" }]);
    expect(variant2.body.tools).toEqual([
      { type: "function", name: "ping", description: "", parameters: {} },
    ]);
  });

  it("normalizes Responses skip paths for dsh headless and session-init bypass while keeping Chat passthrough", async () => {
    const baseInput = {
      skip: true,
      config: injectionConfig,
      protocol: "openai" as const,
      traceId: "trace-1",
      keyId: "key-1",
      modelId: "deepseek-chat",
      isStream: false,
      userId: "user-1",
      spaceId: "space-1",
      sessionKey: "session-1",
      sessionInfo: undefined,
    };

    // dsh headless: agentSource=dsh with non-empty tools lacking ask_user_question sets skip=true.
    const headlessBody: Record<string, unknown> = {
      model: "deepseek-chat",
      input: [{ role: "user", content: "hello" }],
      tools: [
        { type: "function", function: { name: "", description: "empty", parameters: {} } },
        { type: "function", function: { name: "   ", description: "spaces", parameters: {} } },
        {
          type: "function",
          function: { name: "read_file", description: "read", parameters: {}, strict: true },
        },
        { type: "web_search_preview" },
      ],
    };
    const headlessMessages: unknown[] = [];
    const headless = await stageInjectionRunner({
      ...baseInput,
      agentSource: "dsh",
      requestPath: "/dsh/space-1/v1/responses",
      body: headlessBody,
      messages: headlessMessages,
    });
    expect("messages" in headless.body).toBe(false);
    expect(headless.body.input).toEqual([{ role: "user", content: "hello" }]);
    expect(headless.body.tools).toEqual([
      { type: "function", name: "read_file", description: "read", parameters: {}, strict: true },
      { type: "web_search_preview" },
    ]);
    expect(headless.messages).toBe(headlessMessages);

    // session-init bypass: bypassed session-init writes messages back before setting skip=true.
    const bypassMessages = [{ role: "user", content: "session-init writeback" }];
    const bypass = await stageInjectionRunner({
      ...baseInput,
      agentSource: "dsh",
      requestPath: "/dsh/space-1/v1/responses",
      body: {
        model: "deepseek-chat",
        input: [{ role: "user", content: "hello" }],
        messages: bypassMessages,
        tools: [
          { type: "function", function: { name: "  ", description: "blank", parameters: {} } },
          { type: "function", function: { name: "ping", description: "", parameters: {} } },
        ],
      },
      messages: bypassMessages,
    });
    expect("messages" in bypass.body).toBe(false);
    expect(bypass.body.input).toEqual([{ role: "user", content: "hello" }]);
    expect(bypass.body.tools).toEqual([
      { type: "function", name: "ping", description: "", parameters: {} },
    ]);
    expect(bypass.messages).toBe(bypassMessages);

    // Injection disabled is also a skip gate and must still normalize Responses bodies.
    const disabled = await stageInjectionRunner({
      ...baseInput,
      skip: false,
      config: { ...DEFAULT_CONFIG, injection: { ...DEFAULT_CONFIG.injection, enabled: false } },
      agentSource: "dsh",
      requestPath: "/dsh/space-1/v1/responses",
      body: {
        model: "deepseek-chat",
        input: [{ role: "user", content: "hello" }],
        messages: bypassMessages,
        tools: [{ type: "function", function: { name: "ping", description: "", parameters: {} } }],
      },
      messages: bypassMessages,
    });
    expect("messages" in disabled.body).toBe(false);
    expect(disabled.body.tools).toEqual([
      { type: "function", name: "ping", description: "", parameters: {} },
    ]);

    // Chat skip path stays byte-for-byte passthrough, including nested tools and blank names.
    const chatBody: Record<string, unknown> = {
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
    const chatMessages = chatBody.messages as unknown[];
    const chat = await stageInjectionRunner({
      ...baseInput,
      agentSource: "dsh",
      requestPath: "/dsh/space-1/v1/chat/completions",
      body: chatBody,
      messages: chatMessages,
    });
    expect(chat.body).toBe(chatBody);
    expect(chat.body.messages).toBe(chatMessages);
    expect(chat.body.tools).toEqual(chatBody.tools);
    expect(chat.messages).toBe(chatMessages);
  });
});
