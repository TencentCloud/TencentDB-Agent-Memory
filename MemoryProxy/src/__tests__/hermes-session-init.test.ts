import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createApp } from "../server.js";
import { DEFAULT_CONFIG } from "../config.js";
import { handleSessionInit, SessionStore, getSessionStore } from "../session/index.js";
import { __resetSessionStoreForTests } from "../session/store.js";
import { extractHermesAnswers, HERMES_BYPASS_TEXT } from "../session/hermes/extractor.js";
import { buildClarifyArgs, buildFormResponse, TOOL_NAME, TOOLCALL_PREFIX } from "../session/hermes/form.js";
import { isHermesHeadless } from "../session/client-capabilities.js";
import { isHeaderOnlyAgent } from "../session/preset.js";
import { resolveAgentStrategy } from "../pipeline/strategies/agent/index.js";
import { sanitizeThinkingBlocks } from "../pipeline/runners/anthropic.js";
import { stageSessionResetPreHook } from "../pipeline/stages/session-reset-pre-hook.js";
import { matchWhitelistEndpoint } from "../routes/whitelist.js";
import type { MetadataClient } from "../meta/client.js";
import type { ProxyConfig, SessionInitConfig } from "../types.js";

const DEFAULT_TASK_ID = "default";
const BASE_CONFIG = {
  enabled: true,
  defaultTaskId: DEFAULT_TASK_ID,
  maxRetries: 3,
  skipAssetConfirm: false,
  headerAutoSelect: {
    enabled: true, teamHeader: "x-team-id", agentHeader: "x-agent-id", taskHeader: "x-task-id", onMismatch: "form",
  },
} as SessionInitConfig;

interface FakeTeamSpec {
  team_id: string;
  name: string;
  agents: Array<{ agent_id: string; name: string }>;
  tasks: Array<{ task_id: string; title: string }>;
}

const FIVE_TEAMS: FakeTeamSpec[] = [
  { team_id: "team-000-11110000", name: "Team0", agents: [{ agent_id: "agt-000-11110000", name: "A0" }], tasks: [] },
  { team_id: "team-001-22220000", name: "Team1", agents: [{ agent_id: "agt-001-22220000", name: "A1" }], tasks: [] },
  { team_id: "team-002-33330000", name: "Team2", agents: [{ agent_id: "agt-002-33330000", name: "A2" }], tasks: [] },
  { team_id: "team-003-44440000", name: "Team3", agents: [{ agent_id: "agt-003-44440000", name: "A3" }], tasks: [] },
  {
    team_id: "team-004-55550000", name: "Team4",
    agents: [
      { agent_id: "agt-a-66660000", name: "AlphaAgent" },
      { agent_id: "agt-b-77770000", name: "BetaAgent" },
      { agent_id: "agt-c-77771111", name: "GammaAgent" },
      { agent_id: "agt-d-77772222", name: "DeltaAgent" },
      { agent_id: "agt-e-77773333", name: "EpsilonAgent" },
    ],
    tasks: [
      { task_id: "tsk-1-88880000", title: "Task1" },
      { task_id: "tsk-2-88881111", title: "Task2" },
      { task_id: "tsk-3-88882222", title: "Task3" },
      { task_id: "tsk-4-99990000", title: "Task4" },
    ],
  },
];

function makeMeta(teams: FakeTeamSpec[]): MetadataClient {
  return {
    listTeams: async () => teams.map((t) => ({ team_id: t.team_id, name: t.name })),
    listAgents: async (id: string) => (teams.find((t) => t.team_id === id)?.agents ?? []).map((a) => ({ ...a, description: null })),
    listTasks: async (id: string) => teams.find((t) => t.team_id === id)?.tasks ?? [],
    getAgent: async (id: string) => {
      const a = teams.flatMap((t) => t.agents).find((x) => x.agent_id === id);
      if (!a) throw new Error(`missing agent ${id}`);
      return { ...a, description: null, prompt: "You are helpful." };
    },
    getTask: async (id: string) => {
      const tk = teams.flatMap((t) => t.tasks).find((x) => x.task_id === id);
      if (!tk) throw new Error(`missing task ${id}`);
      return { ...tk, description: null };
    },
    getUserSessionDefault: async () => null,
  } as unknown as MetadataClient;
}

function parseAnthropicSse(sse: string) {
  let thinkingSig: string | undefined;
  let toolUseId: string | undefined;
  let toolName: string | undefined;
  let partial = "";
  for (const frame of sse.split("\n\n")) {
    const line = frame.split("\n").find((l) => l.startsWith("data: "));
    if (!line) continue;
    const evt = JSON.parse(line.slice(6));
    if (evt.type === "content_block_start" && evt.content_block?.type === "tool_use") {
      toolUseId = evt.content_block.id;
      toolName = evt.content_block.name;
    } else if (evt.type === "content_block_delta" && evt.delta?.type === "signature_delta") {
      thinkingSig = evt.delta.signature;
    } else if (evt.type === "content_block_delta" && evt.delta?.type === "input_json_delta") {
      partial += evt.delta.partial_json;
    }
  }
  const input = partial ? (JSON.parse(partial) as { questions: Array<{ question: string; choices: string[] }> }) : undefined;
  return { thinkingSig, toolUseId, toolName, input };
}

function clarifyJson(userResponse: string | string[], choices: string[]): string {
  return JSON.stringify({ question: "请选择（若选择跳过，本次 Session 将不注入团队资产）", choices_offered: choices, user_response: userResponse });
}

describe("Hermes interactive session-init (dual protocol)", () => {
  beforeEach(() => __resetSessionStoreForTests());
  afterEach(() => vi.unstubAllGlobals());

  it("completes Anthropic /v1/messages multi-turn flow with pagination, retry page preservation, mixed tool_result blocks, and systemAppend", async () => {
    const store = new SessionStore();
    const meta = makeMeta(FIVE_TEAMS);
    const reqCtx = { stream: true, modelId: "claude-test", protocol: "anthropic" as const, hermesHeadless: false };
    const step = (msgs: Record<string, unknown>[]) =>
      handleSessionInit("ses_an", "u1", msgs, BASE_CONFIG, store, reqCtx, "hermes", meta, "sk-mem-1", "sp1");

    // 1. uninitialized -> asset_confirm Anthropic SSE (thinking placeholder must pass sanitizeThinkingBlocks)
    const r1 = await step([{ role: "user", content: "hi" }]);
    expect(r1.intercepted).toBe(true);
    const p1 = parseAnthropicSse(await r1.response!.text());
    expect(p1.toolName).toBe(TOOL_NAME);
    expect(p1.toolUseId?.startsWith(TOOLCALL_PREFIX)).toBe(true);
    expect(sanitizeThinkingBlocks({ messages: [{ role: "assistant", content: [{ type: "thinking", thinking: "", signature: p1.thinkingSig }] }] }).removed).toBe(0);

    // 2. multiple Anthropic tool_result blocks + sibling <system-reminder> -> picks latest matching block -> team page 0
    const r2 = await step([{
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: `${TOOLCALL_PREFIX}stale`, content: clarifyJson("否，本次不关联", ["是，关联团队资产", "否，本次不关联"]) },
        { type: "tool_result", tool_use_id: p1.toolUseId, content: clarifyJson("是，关联团队资产", ["是，关联团队资产", "否，本次不关联"]) },
        { type: "text", text: "<system-reminder>trailing metadata</system-reminder>" },
      ],
    }]);
    const p2 = parseAnthropicSse(await r2.response!.text());
    expect(p2.input?.questions[0].choices).toEqual(["Team0 (11110000)", "Team1 (22220000)", "Team2 (33330000)", "更多 →"]);

    // 3. click "更多 →" -> team page 1
    const r3 = await step([{ role: "user", content: [{ type: "tool_result", tool_use_id: p2.toolUseId, content: clarifyJson("更多 →", p2.input!.questions[0].choices) }] }]);
    const p3 = parseAnthropicSse(await r3.response!.text());
    expect(p3.input?.questions[0].choices).toEqual(["Team3 (44440000)", "Team4 (55550000)"]);
    expect(p3.input?.questions[0].question).toContain("第 2/2 页");

    // 4. empty response on page 1 -> retry stays on page 1 (never resets to page 0)
    const r4 = await step([{ role: "user", content: [{ type: "tool_result", tool_use_id: p3.toolUseId, content: clarifyJson("", p3.input!.questions[0].choices) }] }]);
    const p4 = parseAnthropicSse(await r4.response!.text());
    expect(p4.input?.questions[0].question.startsWith("⚠️ ")).toBe(true);
    expect(p4.input?.questions[0].choices).toEqual(["Team3 (44440000)", "Team4 (55550000)"]);

    // 5. pick Team4 (echoed choices include "更多 →" which must NOT re-trigger pagination) -> agent_select page 0
    const r5 = await step([{ role: "user", content: [{ type: "tool_result", tool_use_id: p4.toolUseId, content: clarifyJson("Team4 (55550000)", ["Team3 (44440000)", "Team4 (55550000)", "更多 →"]) }] }]);
    const p5 = parseAnthropicSse(await r5.response!.text());
    expect(p5.input?.questions[0].choices).toEqual(["AlphaAgent (66660000)", "BetaAgent (77770000)", "GammaAgent (77771111)", "更多 →"]);

    // 6. paginate agent_select -> page 1 -> pick EpsilonAgent -> task_select page 0
    const r6 = await step([{ role: "user", content: [{ type: "tool_result", tool_use_id: p5.toolUseId, content: clarifyJson("更多 →", p5.input!.questions[0].choices) }] }]);
    const p6 = parseAnthropicSse(await r6.response!.text());
    expect(p6.input?.questions[0].choices).toEqual(["DeltaAgent (77772222)", "EpsilonAgent (77773333)"]);
    const r7 = await step([{ role: "user", content: [{ type: "tool_result", tool_use_id: p6.toolUseId, content: clarifyJson("EpsilonAgent (77773333)", p6.input!.questions[0].choices) }] }]);
    const p7 = parseAnthropicSse(await r7.response!.text());
    expect(p7.input?.questions[0].choices).toEqual(["暂时跳过", "Task1 (88880000)", "Task2 (88881111)", "更多 →"]);

    // 7. paginate task_select -> page 1 -> pick Task4 -> initialized with systemAppend (NO illegal role=system in messages)
    const r8 = await step([{ role: "user", content: [{ type: "tool_result", tool_use_id: p7.toolUseId, content: clarifyJson("更多 →", p7.input!.questions[0].choices) }] }]);
    const p8 = parseAnthropicSse(await r8.response!.text());
    expect(p8.input?.questions[0].choices).toEqual(["Task3 (88882222)", "Task4 (99990000)"]);
    const r9 = await step([{ role: "user", content: [{ type: "tool_result", tool_use_id: p8.toolUseId, content: clarifyJson("Task4 (99990000)", p8.input!.questions[0].choices) }] }]);
    expect(r9.intercepted).toBe(false);
    expect(r9.sessionInfo).toMatchObject({ team_id: "team-004-55550000", agent_id: "agt-e-77773333", task_id: "tsk-4-99990000" });
    expect(r9.systemAppend).toContain("<session_context>");
    expect(r9.systemAppend).toContain("EpsilonAgent");
    expect(r9.messages?.some((m) => m.role === "system")).toBe(false);

    // 8. subsequent initialized turn (Case 3) also returns systemAppend and never mutates Anthropic messages
    const r10 = await step([{ role: "user", content: "follow-up question" }]);
    expect(r10.intercepted).toBe(false);
    expect(r10.systemAppend).toContain("EpsilonAgent");
    expect(r10.messages?.some((m) => m.role === "system")).toBe(false);
  });

  it("completes OpenAI /v1/chat/completions flow with single-agent auto-select cascade and reasoning_content", async () => {
    const store = new SessionStore();
    const meta = makeMeta([
      { team_id: "team-a-11112222", name: "Alpha", agents: [{ agent_id: "agt-1-33334444", name: "One" }, { agent_id: "agt-2-55556666", name: "Two" }], tasks: [] },
      { team_id: "team-b-99990000", name: "SoloTeam", agents: [{ agent_id: "agt-solo-aaaa1111", name: "SoloAgent" }], tasks: [] },
    ]);
    const cfg: SessionInitConfig = { ...BASE_CONFIG, skipAssetConfirm: true };
    const reqCtx = { stream: false, modelId: "gpt-test", protocol: "openai" as const, hermesHeadless: false };

    const r1 = await handleSessionInit("ses_oa", "u1", [{ role: "user", content: "hi" }], cfg, store, reqCtx, "hermes", meta, "sk-mem-1", "sp1");
    expect(r1.intercepted).toBe(true);
    const body1 = await r1.response!.json();
    const tc = body1.choices[0].message.tool_calls[0];
    expect(tc.function.name).toBe(TOOL_NAME);
    expect(tc.id.startsWith(TOOLCALL_PREFIX)).toBe(true);
    expect(body1.choices[0].message.reasoning_content).toBeTruthy();

    // Pick SoloTeam (1 agent + 1 virtual default task) -> auto-selects without solo-page throw
    const r2 = await handleSessionInit(
      "ses_oa", "u1",
      [{ role: "user", content: "hi" }, { role: "tool", tool_call_id: tc.id, content: clarifyJson("SoloTeam (99990000)", ["Alpha (11112222)", "SoloTeam (99990000)"]) }],
      cfg, store, reqCtx, "hermes", meta, "sk-mem-1", "sp1",
    );
    expect(r2.intercepted).toBe(false);
    expect(r2.sessionInfo).toMatchObject({ agent_id: "agt-solo-aaaa1111", task_id: DEFAULT_TASK_ID });
    expect(r2.systemAppend).toBeUndefined();
    expect(String(r2.messages?.[0].content)).toContain("<session_context>");
  });

  it("renders valid envelopes for OpenAI streaming (with notice) and Anthropic non-streaming", async () => {
    const teams = [{ team_id: "t1-11112222", team_name: "A", agents: [], tasks: [] }, { team_id: "t2-33334444", team_name: "B", agents: [], tasks: [] }];

    const oaStream = buildFormResponse({ teams, stage: "team", stream: true, protocol: "openai", modelId: "m1", notice: "默认配置已失效" });
    expect(oaStream.headers.get("Content-Type")).toBe("text/event-stream");
    const oaText = await oaStream.text();
    expect(oaText).toContain('"reasoning_content":"[proxy session-init form]"');
    expect(oaText).toContain("默认配置已失效");
    expect(oaText).toContain("data: [DONE]");

    const anJson = buildFormResponse({ teams, stage: "team", stream: false, protocol: "anthropic", modelId: "m2" });
    const anBody = await anJson.json();
    expect(anBody.stop_reason).toBe("tool_use");
    expect(anBody.content.map((b: { type: string }) => b.type)).toEqual(["thinking", "tool_use"]);

    // Out-of-range pageIndex clamps both slice and displayed page number
    const fiveOpts = FIVE_TEAMS.map((t) => ({ team_id: t.team_id, team_name: t.name, agents: [], tasks: [] }));
    const clamped = buildClarifyArgs({ teams: fiveOpts, stage: "team", pageIndex: 99 });
    expect(clamped.questions[0].question).toContain("第 2/2 页");
    expect(clamped.questions[0].choices).toEqual(["Team3 (44440000)", "Team4 (55550000)"]);
  });

  it("preserves header-preset registration and bypasses cleanly without preset when Hermes is headless", async () => {
    expect(isHermesHeadless("hermes", { tools: [{ type: "function", function: { name: "clarify" } }] })).toBe(false);
    expect(isHermesHeadless("hermes", { tools: [{ name: "clarify", input_schema: {} }] })).toBe(false);
    expect(isHermesHeadless("hermes", { tools: [{ name: "terminal" }] })).toBe(true);
    expect(isHermesHeadless("hermes", {})).toBe(true);
    expect(isHermesHeadless("claude-code", {})).toBe(false);

    const store = new SessionStore();
    const meta = makeMeta(FIVE_TEAMS);
    const headlessCtx = { stream: true, modelId: "m", protocol: "anthropic" as const, hermesHeadless: true };

    const withPreset = await handleSessionInit(
      "ses_hp", "u1", [{ role: "user", content: "hi" }], BASE_CONFIG, store, headlessCtx, "hermes", meta, "sk-mem-1", "sp1",
      { teamId: "team-004-55550000", agentId: "agt-a-66660000", taskId: "tsk-1-88880000" },
    );
    expect(withPreset.intercepted).toBe(false);
    expect(withPreset.sessionInfo?.agent_id).toBe("agt-a-66660000");
    expect(withPreset.systemAppend).toContain("AlphaAgent");

    const noPreset = await handleSessionInit("ses_h0", "u1", [{ role: "user", content: "hi" }], BASE_CONFIG, store, headlessCtx, "hermes", meta, "sk-mem-1", "sp1");
    expect(noPreset.intercepted).toBe(false);
    expect(noPreset.bypassed).toBe(true);
  });

  it("bypasses immediately on clarify error/timeout/oneshot in EVERY stage (even after SKIP_RE removal)", async () => {
    expect(extractHermesAnswers(JSON.stringify({ error: "Clarify unavailable" }))).toBe(HERMES_BYPASS_TEXT);
    expect(extractHermesAnswers(JSON.stringify({ question: "q", user_response: "The user did not provide a response within the time limit." }))).toBe(HERMES_BYPASS_TEXT);
    expect(extractHermesAnswers(JSON.stringify({ question: "q", user_response: "[oneshot mode: auto]" }))).toBe(HERMES_BYPASS_TEXT);
    expect(extractHermesAnswers(JSON.stringify({ responses: [{ question: "q", user_response: "a" }], timed_out: true }))).toBe(HERMES_BYPASS_TEXT);
    expect(extractHermesAnswers(JSON.stringify({ question: "q", user_response: ["opt1", "opt2"] }))).toBe("opt1 | opt2");
    // Non-clarify JSON shapes must return null (never wipe non-Hermes payloads)
    expect(extractHermesAnswers(JSON.stringify({ question: "q", answer: "Team0" }))).toBeNull();
    expect(extractHermesAnswers(JSON.stringify({ responses: [{ answer: "Team0" }] }))).toBeNull();

    const meta = makeMeta(FIVE_TEAMS);
    const reqCtx = { stream: false, modelId: "m", protocol: "openai" as const, hermesHeadless: false };
    const cachedTeams = FIVE_TEAMS.map((t) => ({
      team_id: t.team_id,
      team_name: t.name,
      agents: t.agents.map((a) => ({ agent_id: a.agent_id, agent_name: a.name })),
      tasks: [{ task_id: DEFAULT_TASK_ID, task_name: "暂时跳过", isDefault: true }, ...t.tasks.map((tk) => ({ task_id: tk.task_id, task_name: tk.title }))],
    }));

    const stages = [
      { status: "pending_asset_confirm", payload: JSON.stringify({ error: "Clarify unavailable" }) },
      { status: "pending_team_select", payload: JSON.stringify({ question: "q", user_response: "The user did not provide a response within the time limit." }) },
      { status: "pending_agent_select", payload: JSON.stringify({ question: "q", user_response: "[oneshot mode: auto]" }) },
      { status: "pending_task_select", payload: JSON.stringify({ responses: [{ question: "q", user_response: "x" }], timed_out: true }) },
    ] as const;

    for (const s of stages) {
      const store = new SessionStore();
      await store.set(`hermes:ses_${s.status}`, {
        status: s.status, keyId: `ses_${s.status}`, startedAt: Date.now(), attemptCount: 0,
        userId: "u1", cachedTeams, selectedTeamId: "team-004-55550000", selectedAgentId: "agt-a-66660000",
      });
      const res = await handleSessionInit(
        `ses_${s.status}`, "u1", [{ role: "tool", tool_call_id: `${TOOLCALL_PREFIX}1`, content: s.payload }],
        BASE_CONFIG, store, reqCtx, "hermes", meta, "sk-mem-1", "sp1",
      );
      expect(res.intercepted, s.status).toBe(false);
      expect(res.bypassed, s.status).toBe(true);
    }

    // Cross-client isolation: CodeBuddy receiving {"error":"..."} must retry, NOT trigger Hermes bypass
    const cbStore = new SessionStore();
    await cbStore.set("codebuddy:ses_cb_err", {
      status: "pending_team_select", keyId: "ses_cb_err", startedAt: Date.now(), attemptCount: 0, userId: "u1", cachedTeams,
    });
    const cbRes = await handleSessionInit(
      "ses_cb_err", "u1", [{ role: "tool", tool_call_id: "call_session_init_1", content: JSON.stringify({ error: "temporary glitch" }) }],
      BASE_CONFIG, cbStore, { stream: false, modelId: "m", protocol: "openai" }, "codebuddy", meta, "sk-mem-1", "sp1",
    );
    expect(cbRes.intercepted).toBe(true);
    expect(cbRes.bypassed).toBeFalsy();
  });

  it("handles mem:session-reset for interactive Hermes and rejects it cleanly for headless Hermes", async () => {
    const store = getSessionStore();
    const key = "hermes:ses_reset";
    await store.set(key, {
      status: "initialized", keyId: "ses_reset", startedAt: Date.now(), attemptCount: 0, userId: "u1",
      sessionInfo: { session_id: "ses_reset", user_id: "u1", team_id: "t1", agent_id: "a1", space_id: "sp1", created_at: new Date().toISOString() },
    });

    const base = {
      c: {} as any, config: {} as ProxyConfig, body: { messages: [{ role: "user", content: "mem:session-reset" }] },
      agentSource: "hermes", sessionKey: "ses_reset", spaceId: "sp1", userId: "u1",
      isAuxiliary: false, dshHeadless: false, isStream: false, enabled: true,
    };

    const headlessResp = await stageSessionResetPreHook({ ...base, hermesHeadless: true, protocol: "anthropic" });
    expect(await headlessResp?.text()).toContain("hermes headless");
    expect(store.get(key)?.status).toBe("initialized");

    const interactiveResp = await stageSessionResetPreHook({ ...base, hermesHeadless: false, protocol: "openai" });
    expect(interactiveResp).toBeNull();
    expect(store.get(key)?.status).toBe("uninitialized");
    expect(store.get(key)?.resetFlow).toBe(true);
  });

  it("registers Hermes in whitelist, strategy, and non-header-only set", () => {
    expect(isHeaderOnlyAgent("hermes")).toBe(false);
    expect(isHeaderOnlyAgent("openclaw")).toBe(true);
    expect(isHeaderOnlyAgent("pi")).toBe(true);
    expect(resolveAgentStrategy("hermes").supportsSessionForm).toBe(true);
    expect(matchWhitelistEndpoint("/hermes/space-1/v1/messages")?.upstreamEndpoint).toBe("/messages");
    expect(matchWhitelistEndpoint("/hermes/space-1/v1/messages/count_tokens")?.upstreamEndpoint).toBe("/messages/count_tokens");
    expect(matchWhitelistEndpoint("/hermes/space-1/v1/chat/completions")?.upstreamEndpoint).toBe("/chat/completions");
    expect(matchWhitelistEndpoint("/hermes/space-1/v1/embeddings")?.upstreamEndpoint).toBe("/embeddings");
  });

  it("wires interactive clarify and headless fallback end-to-end through both Hono HTTP runners", async () => {
    const upstreamCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const team = FIVE_TEAMS[4];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const reqBody = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
      if (url.startsWith("http://mock-core.test")) {
        if (url.endsWith("/v3/meta/team/list")) return Response.json({ code: 0, data: { items: [{ team_id: team.team_id, name: team.name }], total: 1, limit: 100, offset: 0 } });
        if (url.endsWith("/v3/meta/agent/list")) return Response.json({ code: 0, data: { items: team.agents.map((a) => ({ ...a, description: null })), total: team.agents.length, limit: 100, offset: 0 } });
        if (url.endsWith("/v3/meta/task/list")) return Response.json({ code: 0, data: { items: team.tasks, total: team.tasks.length, limit: 100, offset: 0 } });
        if (url.endsWith("/v3/meta/agent/get")) {
          const a = team.agents.find((x) => x.agent_id === reqBody.agent_id) ?? team.agents[0];
          return Response.json({ code: 0, data: { ...a, description: null, prompt: "Runner prompt" } });
        }
        if (url.endsWith("/v3/meta/task/get")) {
          const tk = team.tasks.find((x) => x.task_id === reqBody.task_id) ?? team.tasks[0];
          return Response.json({ code: 0, data: { ...tk, description: null } });
        }
        return Response.json({ code: 0, data: null });
      }
      if (!url.startsWith("http://mock-upstream.test")) {
        return Response.json({ code: 0, data: null });
      }
      upstreamCalls.push({ url, body: reqBody });
      if (url.includes("/messages")) {
        return Response.json({ id: "msg_up", type: "message", role: "assistant", model: "m", content: [{ type: "text", text: "upstream-ok" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } });
      }
      return Response.json({ id: "chatcmpl_up", object: "chat.completion", created: 1, model: "m", choices: [{ index: 0, message: { role: "assistant", content: "upstream-ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
    }));

    const config: ProxyConfig = {
      ...DEFAULT_CONFIG,
      upstream: { url: "http://mock-upstream.test/v1", apiKey: "up-key", agents: {} },
      coreSkill: { endpoint: "http://mock-core.test", serviceToken: "svc", serviceId: "sp1", timeoutMs: 1500 },
      sessionInit: { ...DEFAULT_CONFIG.sessionInit!, enabled: true },
      creditReport: { url: "", timeoutMs: 500 },
    };
    const app = createApp(config);

    // 1. Anthropic runner: interactive Hermes (has `clarify`) intercepts with clarify SSE, does NOT hit upstream
    const anForm = await app.request("/hermes/sp1/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-user-id": "u1", "x-conversation-id": "http_an_1" },
      body: JSON.stringify({ model: "m", stream: true, tools: [{ name: "clarify", input_schema: {} }], messages: [{ role: "user", content: "hi" }] }),
    });
    expect(anForm.status).toBe(200);
    expect(parseAnthropicSse(await anForm.text()).toolName).toBe(TOOL_NAME);
    expect(upstreamCalls).toHaveLength(0);

    // 2. Anthropic runner: headless Hermes (no `clarify`) rejects mem:session-reset without hitting upstream
    const anReset = await app.request("/hermes/sp1/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-user-id": "u1", "x-conversation-id": "http_an_2" },
      body: JSON.stringify({ model: "m", stream: false, tools: [{ name: "terminal", input_schema: {} }], messages: [{ role: "user", content: "mem:session-reset" }] }),
    });
    expect(await anReset.text()).toContain("hermes headless");
    expect(upstreamCalls).toHaveLength(0);

    // 3. Anthropic runner: headless Hermes without preset bypasses cleanly and forwards to upstream
    const anBypass = await app.request("/hermes/sp1/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-user-id": "u1", "x-conversation-id": "http_an_3" },
      body: JSON.stringify({ model: "m", stream: false, tools: [{ name: "terminal", input_schema: {} }], messages: [{ role: "user", content: "hello" }] }),
    });
    expect(anBypass.status).toBe(200);
    expect(upstreamCalls).toHaveLength(1);

    // 4. OpenAI runner: interactive Hermes (has `clarify`) intercepts with clarify tool_calls JSON
    const oaForm = await app.request("/hermes/sp1/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", "x-user-id": "u1", "x-conversation-id": "http_oa_1" },
      body: JSON.stringify({ model: "m", stream: false, tools: [{ type: "function", function: { name: "clarify" } }], messages: [{ role: "user", content: "hi" }] }),
    });
    const oaFormJson = await oaForm.json();
    expect(oaFormJson.choices[0].message.tool_calls[0].function.name).toBe(TOOL_NAME);
    expect(upstreamCalls).toHaveLength(1);

    // 5. OpenAI runner: headless Hermes rejects mem:session-reset (proves enabled does not short-circuit hermesHeadless)
    const oaReset = await app.request("/hermes/sp1/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", "x-user-id": "u1", "x-conversation-id": "http_oa_2" },
      body: JSON.stringify({ model: "m", stream: false, tools: [], messages: [{ role: "user", content: "mem:session-reset" }] }),
    });
    expect(await oaReset.text()).toContain("hermes headless");

    // 6. OpenAI runner: headless Hermes WITH header preset registers and injects <session_context> before forwarding
    const oaPreset = await app.request("/hermes/sp1/v1/chat/completions", {
      method: "POST",
      headers: {
        "content-type": "application/json", "x-user-id": "u1", "x-conversation-id": "http_oa_3",
        "x-team-id": team.team_id, "x-agent-id": team.agents[0].agent_id,
      },
      body: JSON.stringify({ model: "m", stream: false, tools: [], messages: [{ role: "user", content: "hello" }] }),
    });
    expect(oaPreset.status).toBe(200);
    expect(upstreamCalls).toHaveLength(2);
    const forwardedMsgs = upstreamCalls[1].body.messages as Array<{ role: string; content: string }>;
    expect(forwardedMsgs[0].role).toBe("system");
    expect(forwardedMsgs[0].content).toContain("<session_context>");
    expect(forwardedMsgs[0].content).toContain("AlphaAgent");
  });
});
