import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  TurnToolCallLimiter,
  buildSearchLimitReachedText,
} from "./turn-tool-call-limiter.js";
import register, { resetSearchCallLimiter } from "../../index.js";
import { TdaiCore } from "../core/tdai-core.js";

describe("TurnToolCallLimiter", () => {
  it("allows up to 3 calls for a single search tool and blocks the 4th (idempotently on retry)", () => {
    const limiter = new TurnToolCallLimiter();

    for (let i = 1; i <= 3; i++) {
      const d = limiter.onBeforeToolCall({
        toolName: "tdai_memory_search",
        toolCallId: `tc-${i}`,
        sessionKey: "sess-1",
      });
      expect(d?.allowed).toBe(true);
      expect(d?.count).toBe(i);
      expect(limiter.consumeDecision(`tc-${i}`)?.allowed).toBe(true);
      // Allowed decision is deleted once consumed
      expect(limiter.consumeDecision(`tc-${i}`)).toBeUndefined();
    }

    const d4 = limiter.onBeforeToolCall({
      toolName: "tdai_memory_search",
      toolCallId: "tc-4",
      sessionKey: "sess-1",
    });
    expect(d4?.allowed).toBe(false);
    expect(d4?.count).toBe(4);
    expect(d4?.limit).toBe(3);

    // Blocked decision stays blocked if the host retries execute with the same toolCallId
    expect(limiter.consumeDecision("tc-4")?.allowed).toBe(false);
    expect(limiter.consumeDecision("tc-4")?.allowed).toBe(false);
  });

  it("enforces a combined 3-call limit across tdai_memory_search and tdai_conversation_search", () => {
    const limiter = new TurnToolCallLimiter();

    limiter.onBeforeToolCall({ toolName: "tdai_memory_search", toolCallId: "c1", sessionKey: "s1" });
    limiter.onBeforeToolCall({ toolName: "tdai_conversation_search", toolCallId: "c2", sessionKey: "s1" });
    limiter.onBeforeToolCall({ toolName: "tdai_memory_search", toolCallId: "c3", sessionKey: "s1" });
    const d4 = limiter.onBeforeToolCall({ toolName: "tdai_conversation_search", toolCallId: "c4", sessionKey: "s1" });

    expect(limiter.consumeDecision("c1")?.allowed).toBe(true);
    expect(limiter.consumeDecision("c2")?.allowed).toBe(true);
    expect(limiter.consumeDecision("c3")?.allowed).toBe(true);
    expect(d4?.allowed).toBe(false);
    expect(limiter.consumeDecision("c4")?.allowed).toBe(false);
  });

  it("ignores non-limited tools such as tdai_read_file", () => {
    const limiter = new TurnToolCallLimiter();

    for (let i = 1; i <= 5; i++) {
      expect(
        limiter.onBeforeToolCall({
          toolName: "tdai_read_file",
          toolCallId: `read-${i}`,
          sessionKey: "s1",
        }),
      ).toBeUndefined();
    }

    const d1 = limiter.onBeforeToolCall({
      toolName: "tdai_memory_search",
      toolCallId: "search-1",
      sessionKey: "s1",
    });
    expect(d1?.allowed).toBe(true);
    expect(d1?.count).toBe(1);
  });

  it("isolates counts and decisions across concurrent sessions even with identical toolCallId shapes", () => {
    const limiter = new TurnToolCallLimiter();

    for (let i = 1; i <= 3; i++) {
      limiter.onBeforeToolCall({
        toolName: "tdai_memory_search",
        toolCallId: `call_${i}`,
        sessionKey: "session-A",
      });
    }
    // Both sessions emit toolCallId "call_4" concurrently
    const a4 = limiter.onBeforeToolCall({
      toolName: "tdai_memory_search",
      toolCallId: "call_4",
      sessionKey: "session-A",
    });
    const b1 = limiter.onBeforeToolCall({
      toolName: "tdai_memory_search",
      toolCallId: "call_4",
      sessionKey: "session-B",
    });

    expect(a4?.allowed).toBe(false);
    expect(b1?.allowed).toBe(true);
    expect(b1?.count).toBe(1);
    expect(limiter.consumeDecision("call_4", "session-A")?.allowed).toBe(false);
    expect(limiter.consumeDecision("call_4", "session-B")?.allowed).toBe(true);
  });

  it("is idempotent on (sessionKey, toolCallId) when duplicate before_tool_call hooks fire", () => {
    const limiter = new TurnToolCallLimiter();

    const first = limiter.onBeforeToolCall({
      toolName: "tdai_memory_search",
      toolCallId: "dup-1",
      sessionKey: "s1",
    });
    const second = limiter.onBeforeToolCall({
      toolName: "tdai_memory_search",
      toolCallId: "dup-1",
      sessionKey: "s1",
    });

    expect(first?.count).toBe(1);
    expect(second?.count).toBe(1);
    expect(second?.allowed).toBe(true);
  });

  it("does not reset mid-turn when before_prompt_build fires without turnId/runId (prompt rebuild / fallback)", () => {
    const limiter = new TurnToolCallLimiter();

    // Realistic OpenClaw shape: before_prompt_build fires with no runId / no currentUserMessageId
    limiter.onTurnStart("s1", undefined);
    limiter.onBeforeToolCall({ toolName: "tdai_memory_search", toolCallId: "p-1", sessionKey: "s1" });
    limiter.onBeforeToolCall({ toolName: "tdai_conversation_search", toolCallId: "p-2", sessionKey: "s1" });

    // Second before_prompt_build mid-turn (model fallback / prompt rebuild) with no identity
    limiter.onTurnStart("s1", "");
    limiter.onBeforeToolCall({ toolName: "tdai_memory_search", toolCallId: "p-3", sessionKey: "s1" });
    const d4 = limiter.onBeforeToolCall({ toolName: "tdai_memory_search", toolCallId: "p-4", sessionKey: "s1" });

    expect(d4?.allowed).toBe(false);
    expect(d4?.count).toBe(4);

    // agent_end resets for the next turn
    limiter.onTurnEnd("s1");
    const nextTurn = limiter.onBeforeToolCall({ toolName: "tdai_memory_search", toolCallId: "p-5", sessionKey: "s1" });
    expect(nextTurn?.allowed).toBe(true);
    expect(nextTurn?.count).toBe(1);
  });

  it("keys turn resets on stable currentUserMessageId and runId transitions", () => {
    const limiter = new TurnToolCallLimiter();

    // Turn 1 (msg-1): use 3 calls
    limiter.onTurnStart("s1", "msg-1");
    for (let i = 1; i <= 3; i++) {
      limiter.onBeforeToolCall({
        toolName: "tdai_memory_search",
        toolCallId: `t1-${i}`,
        sessionKey: "s1",
        runId: "run-1",
      });
    }

    // Mid-turn rebuild with SAME currentUserMessageId must NOT reset
    limiter.onTurnStart("s1", "msg-1");
    const blocked = limiter.onBeforeToolCall({
      toolName: "tdai_memory_search",
      toolCallId: "t1-4",
      sessionKey: "s1",
      runId: "run-1",
    });
    expect(blocked?.allowed).toBe(false);

    // onTurnEnd clears session counter, but preserves in-flight blocked decision t1-4
    limiter.onTurnEnd("s1");
    expect(limiter.consumeDecision("t1-4")?.allowed).toBe(false);

    // Turn 2: new currentUserMessageId resets
    limiter.onTurnStart("s1", "msg-2");
    const t2Call1 = limiter.onBeforeToolCall({
      toolName: "tdai_memory_search",
      toolCallId: "t2-1",
      sessionKey: "s1",
      runId: "run-2",
    });
    expect(t2Call1?.allowed).toBe(true);
    expect(t2Call1?.count).toBe(1);

    // Exhaust turn 2
    limiter.onBeforeToolCall({ toolName: "tdai_memory_search", toolCallId: "t2-2", sessionKey: "s1", runId: "run-2" });
    limiter.onBeforeToolCall({ toolName: "tdai_memory_search", toolCallId: "t2-3", sessionKey: "s1", runId: "run-2" });

    // Turn 3 starts via runId change directly even without before_prompt_build / agent_end
    const t3Call1 = limiter.onBeforeToolCall({
      toolName: "tdai_conversation_search",
      toolCallId: "t3-1",
      sessionKey: "s1",
      runId: "run-3",
    });
    expect(t3Call1?.allowed).toBe(true);
    expect(t3Call1?.count).toBe(1);
  });

  it("fails open when toolCallId or sessionKey is missing", () => {
    const limiter = new TurnToolCallLimiter();

    expect(
      limiter.onBeforeToolCall({
        toolName: "tdai_memory_search",
        toolCallId: "",
        sessionKey: "s1",
      }),
    ).toBeUndefined();
    expect(
      limiter.onBeforeToolCall({
        toolName: "tdai_memory_search",
        toolCallId: "tc-1",
        sessionKey: undefined,
      }),
    ).toBeUndefined();
    expect(limiter.consumeDecision("unknown-id")).toBeUndefined();
  });

  it("expires stale turn state using fixed startedAt TTL (blocked retries do not extend lock)", () => {
    let clock = 1_000;
    const limiter = new TurnToolCallLimiter({ ttlMs: 5_000, now: () => clock });

    for (let i = 1; i <= 3; i++) {
      limiter.onBeforeToolCall({
        toolName: "tdai_memory_search",
        toolCallId: `ttl-${i}`,
        sessionKey: "s1",
      });
    }

    // At t = 4_000ms: still within TTL -> blocked (and must NOT extend startedAt)
    clock = 4_000;
    const blocked = limiter.onBeforeToolCall({
      toolName: "tdai_memory_search",
      toolCallId: "ttl-4",
      sessionKey: "s1",
    });
    expect(blocked?.allowed).toBe(false);

    // At t = 6_500ms: > 5_000ms since startedAt (1_000) -> self-healed
    clock = 6_500;
    const healed = limiter.onBeforeToolCall({
      toolName: "tdai_memory_search",
      toolCallId: "ttl-5",
      sessionKey: "s1",
    });
    expect(healed?.allowed).toBe(true);
    expect(healed?.count).toBe(1);
  });

  it("evicts oldest entries when maxEntries cap is exceeded", () => {
    let clock = 100;
    const limiter = new TurnToolCallLimiter({ maxEntries: 2, now: () => ++clock });

    limiter.onBeforeToolCall({ toolName: "tdai_memory_search", toolCallId: "m1", sessionKey: "s1" });
    limiter.onBeforeToolCall({ toolName: "tdai_memory_search", toolCallId: "m2", sessionKey: "s2" });
    limiter.onBeforeToolCall({ toolName: "tdai_memory_search", toolCallId: "m3", sessionKey: "s3" });

    const stats = limiter.getStats();
    expect(stats.sessions).toBeLessThanOrEqual(2);
    expect(stats.pendingDecisions).toBeLessThanOrEqual(2);
  });
});

describe("register(api) — Plan D integration", () => {
  let tmpStateDir: string | undefined;

  afterEach(() => {
    resetSearchCallLimiter();
    vi.restoreAllMocks();
    if (tmpStateDir) {
      rmSync(tmpStateDir, { recursive: true, force: true });
      tmpStateDir = undefined;
    }
  });

  it("blocks the 4th combined search call across mid-turn prompt rebuilds without invoking TdaiCore", async () => {
    tmpStateDir = mkdtempSync(join(tmpdir(), "tdai-limiter-test-"));

    vi.spyOn(TdaiCore.prototype, "initialize").mockResolvedValue(undefined);
    vi.spyOn(TdaiCore.prototype, "destroy").mockResolvedValue(undefined);
    const searchMemoriesSpy = vi
      .spyOn(TdaiCore.prototype, "searchMemories")
      .mockResolvedValue({ text: "ok-mem", total: 1, strategy: "fts" });
    const searchConversationsSpy = vi
      .spyOn(TdaiCore.prototype, "searchConversations")
      .mockResolvedValue({ text: "ok-conv", total: 1 });

    const hooks = new Map<string, Array<(...args: any[]) => any>>();
    const tools = new Map<string, { execute: (id: string, params: Record<string, unknown>) => Promise<any> }>();

    const mockApi = {
      registrationMode: "full",
      pluginConfig: { recall: { enabled: true }, capture: { enabled: false }, report: { enabled: false } },
      config: {},
      runtime: {
        state: { resolveStateDir: () => tmpStateDir },
        agent: {},
      },
      logger: {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
        debug: vi.fn(),
      },
      on(name: string, handler: (...args: any[]) => any) {
        const list = hooks.get(name) ?? [];
        list.push(handler);
        hooks.set(name, list);
      },
      registerTool(def: any) {
        tools.set(def.name, def);
      },
      registerCli: vi.fn(),
    };

    register(mockApi as any);

    const fireHook = async (name: string, event: any, ctx: any) => {
      for (const h of hooks.get(name) ?? []) {
        await h(event, ctx);
      }
    };

    const memTool = tools.get("tdai_memory_search")!;
    const convTool = tools.get("tdai_conversation_search")!;
    expect(memTool).toBeDefined();
    expect(convTool).toBeDefined();

    // Realistic payload: before_prompt_build without runId fires twice mid-turn
    await fireHook("before_prompt_build", { prompt: "hello" }, { sessionKey: "s-int" });
    await fireHook("before_tool_call", { toolName: "tdai_memory_search", toolCallId: "id-1", params: { query: "q1" } }, { sessionKey: "s-int" });
    expect((await memTool.execute("id-1", { query: "q1" })).content[0].text).toBe("ok-mem");

    await fireHook("before_prompt_build", { prompt: "hello" }, { sessionKey: "s-int" });
    await fireHook("before_tool_call", { toolName: "tdai_conversation_search", toolCallId: "id-2", params: { query: "q2" } }, { sessionKey: "s-int" });
    expect((await convTool.execute("id-2", { query: "q2" })).content[0].text).toBe("ok-conv");

    await fireHook("before_tool_call", { toolName: "tdai_memory_search", toolCallId: "id-3", params: { query: "q3" } }, { sessionKey: "s-int" });
    expect((await memTool.execute("id-3", { query: "q3" })).content[0].text).toBe("ok-mem");

    // 4th call is blocked via early-return and never hits TdaiCore (even if retried)
    await fireHook("before_tool_call", { toolName: "tdai_conversation_search", toolCallId: "id-4", params: { query: "q4" } }, { sessionKey: "s-int" });
    const r4 = await convTool.execute("id-4", { query: "q4" });
    expect(r4.content[0].text).toBe(buildSearchLimitReachedText(3));
    expect(r4.details.limitReached).toBe(true);
    const r4Retry = await convTool.execute("id-4", { query: "q4" });
    expect(r4Retry.details.limitReached).toBe(true);
    expect(searchMemoriesSpy).toHaveBeenCalledTimes(2);
    expect(searchConversationsSpy).toHaveBeenCalledTimes(1);

    // Even when capture.enabled=false and agent_end reports success=false, next turn resets
    await fireHook("agent_end", { success: false, messages: [] }, { sessionKey: "s-int" });
    await fireHook("before_tool_call", { toolName: "tdai_memory_search", toolCallId: "id-5", params: { query: "q5" } }, { sessionKey: "s-int" });
    expect((await memTool.execute("id-5", { query: "q5" })).content[0].text).toBe("ok-mem");
    expect(searchMemoriesSpy).toHaveBeenCalledTimes(3);
  });
});
