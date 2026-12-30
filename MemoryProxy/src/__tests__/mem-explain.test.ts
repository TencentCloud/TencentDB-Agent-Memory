import { afterEach, describe, expect, it, vi } from "vitest";
import { InjectionPipeline } from "../injection/pipeline.js";
import { HookRegistryImpl } from "../injection/registry.js";
import { OpenAIAdapter } from "../injection/adapters/openai.js";
import type { AgentContextMetadata } from "../injection/types.js";
import { lastSummary, recordSummary } from "../injection/last-summary.js";
import { getHelpText, parseCommandFromText } from "../mem-command/index.js";
import { stageMemCommandIntercept, type MemCommandInterceptInput } from "../pipeline/stages/mem-command-intercept.js";

const session = { session_id: "sid", team_id: "t", agent_id: "a", user_id: "u", user_key: "private-key" };
const meta: AgentContextMetadata = {
  protocol: "openai", traceId: "trace", keyId: "key", modelId: "model", stream: false,
  userId: "u", spaceId: "space", sessionKey: "conversation", agentSource: "codex", custom: { session },
};

async function query(sessionKey = meta.sessionKey!) {
  const createTdaiClientFn = vi.fn();
  const response = await stageMemCommandIntercept({
    enabled: true, protocol: "responses", userText: "mem:explain", agentSource: meta.agentSource,
    sessionInfo: session, spaceId: meta.spaceId!, userId: meta.userId!, sessionKey,
    createTdaiClientFn, isStream: false, body: {}, injectionSkipped: false,
    sessionJustRegistered: false, config: {} as MemCommandInterceptInput["config"],
    apiKey: "", modelId: "model", upstreamUrl: "", messages: [], bodyMessages: [],
    assistantContentFormat: "responses-message", startTime: "", keyId: "key", upstreamProtocol: "responses",
  });
  expect(createTdaiClientFn).not.toHaveBeenCalled();
  return response!.text();
}

afterEach(() => vi.useRealTimers());

describe("mem:explain", () => {
  it("explains a real pipeline run without forwarding contents or errors", async () => {
    const registry = new HookRegistryImpl();
    const hook = { point: "system.prefix" as const, priority: 1, description: "test" };
    registry.register({ ...hook, id: "example", execute: () => [{ type: "text", content: "private-block" }] });
    registry.register({ ...hook, id: "broken", execute: () => { throw new Error("private-error"); } });
    const pipeline = new InjectionPipeline(registry, new Map([["openai", new OpenAIAdapter()]]));
    await pipeline.process({ messages: [{ role: "user", content: "private-prompt" }] }, meta);
    const report = await query();
    expect(report).toContain("example | 完成 | 1");
    expect(report).toContain("broken | 失败 | 0");
    expect(report).not.toContain("private-");
    expect(await query()).toContain("example");
    expect(await query("another")).toContain("没有当前会话");
    expect(getHelpText()).toContain("mem:explain");
    expect(parseCommandFromText("mem:explain this")).toBeNull();
  });

  it("replaces stale results on failure and ignores read-only forks", async () => {
    recordSummary(meta, 5, []);
    expect(await query()).toContain("没有执行注入器");
    const pipeline = new InjectionPipeline(new HookRegistryImpl(), new Map());
    await expect(pipeline.process({}, meta)).rejects.toThrow();
    recordSummary({ ...meta, readOnly: true }, 7, []);
    expect(await query()).toContain("注入流程失败");
  });

  it("isolates users, spaces, clients and session bindings", () => {
    recordSummary(meta, 8, []);
    expect(lastSummary(meta, session)?.durationMs).toBe(8);
    expect(lastSummary({ ...meta, userId: "v" }, { ...session, user_id: "v" })).toBeUndefined();
    expect(lastSummary({ ...meta, spaceId: "other" }, session)).toBeUndefined();
    expect(lastSummary({ ...meta, agentSource: "other" }, session)).toBeUndefined();
    for (const key of ["team_id", "agent_id", "task_id", "session_id", "created_at"]) {
      expect(lastSummary(meta, { ...session, [key]: "other" })).toBeUndefined();
    }
    recordSummary({ ...meta, userId: "anonymous" }, 9, []);
    expect(lastSummary({ ...meta, userId: "anonymous" }, session)).toBeUndefined();
  });

  it("expires entries and evicts the oldest sessions", () => {
    vi.useFakeTimers();
    recordSummary(meta, 1, []);
    vi.advanceTimersByTime(600_000);
    expect(lastSummary(meta, session)).toBeUndefined();
    recordSummary(meta, 2, []);
    for (let i = 0; i < 1000; i++) recordSummary({ ...meta, sessionKey: String(i) }, 3, []);
    expect(lastSummary(meta, session)).toBeUndefined();
    expect(lastSummary({ ...meta, sessionKey: "999" }, session)?.durationMs).toBe(3);
  });
});
