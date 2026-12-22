import { describe, expect, it, vi } from "vitest";
import { detectClientCapabilities } from "../../client-capabilities.js";
import { buildFormResponse, ASSET_CONFIRM_YES, ASSET_CONFIRM_NO } from "../form.js";
import {
  extractAssetConfirm,
  extractTeamFromOptionText,
  extractAgentOnly,
  extractTaskOnly,
  extractFromOptionText,
  extractStructured,
  extractBulletQaAnswer,
  BYPASS_MARKER,
} from "../extractor.js";
import { getLastUserMessageText } from "../cleaner.js";
import { handleSessionInit } from "../../index.js";
import { SessionStore } from "../../store.js";
import { MORE_LABEL } from "../../claude-code/form.js";
import type { TeamOption } from "../../types.js";
import type { SessionInitConfig, ProxyConfig } from "../../../types.js";

vi.mock("../../../wecom-identity.js", () => ({
  resolveWecomName: vi.fn(async () => null),
  saveWecomName: vi.fn(async (_c: unknown, _k: string, name: string) => name),
}));
import { requireWecomIdentity, WECOM_NAME_CALL_ID } from "../../../wecom-identity-form.js";

const CB_510_OPENAI_TOOLS = [
  { type: "function", function: { name: "Read", parameters: {} } },
  { type: "function", function: { name: "AskUserQuestion", parameters: {} } },
];
const CB_510_ANTHROPIC_TOOLS = [
  { name: "Read", input_schema: {} },
  { name: "AskUserQuestion", input_schema: {} },
];
const CB_LEGACY_TOOLS = [
  { type: "function", function: { name: "ask_followup_question", parameters: { properties: { questions: { type: "array" } } } } },
];

function makeTeams(nTeams: number, nAgents = 5, nTasks = 5): TeamOption[] {
  return Array.from({ length: nTeams }, (_, ti) => ({
    team_id: `team-0000000${ti + 1}`,
    team_name: `Team ${ti + 1}`,
    agents: Array.from({ length: nAgents }, (_, ai) => ({
      agent_id: `agt-${ti + 1}000000${ai + 1}`,
      agent_name: `Agent ${ti + 1}-${ai + 1}`,
      description: ` desc ${ai + 1} `,
    })),
    tasks: Array.from({ length: nTasks }, (_, ki) => ({
      task_id: `tsk-${ti + 1}000000${ki + 1}`,
      task_name: `Task ${ti + 1}-${ki + 1}`,
    })),
  }));
}

function makeMeta(teams: TeamOption[]) {
  return {
    listTeams: vi.fn(async () => teams.map((t) => ({ team_id: t.team_id, name: t.team_name }))),
    listAgents: vi.fn(async (tid: string) =>
      (teams.find((t) => t.team_id === tid)?.agents ?? []).map((a) => ({ agent_id: a.agent_id, name: a.agent_name, description: a.description ?? null })),
    ),
    listTasks: vi.fn(async (tid: string) =>
      (teams.find((t) => t.team_id === tid)?.tasks ?? []).map((tk) => ({ task_id: tk.task_id, title: tk.task_name })),
    ),
    getAgent: vi.fn(async (id: string) => ({ agent_id: id, name: id, prompt: "p" })),
    getTask: vi.fn(async (id: string) => ({ task_id: id, title: id })),
    getUserSessionDefault: vi.fn(async () => null),
    appendParticipationLog: vi.fn(async () => undefined),
  } as any;
}

function assertValid510Payload(args: any) {
  expect(Object.keys(args)).toEqual(["questions"]);
  expect(args.questions.length).toBeGreaterThanOrEqual(1);
  expect(args.questions.length).toBeLessThanOrEqual(4);
  for (const q of args.questions) {
    expect(Object.keys(q).sort()).toEqual(["header", "multiSelect", "options", "question"]);
    expect(q.header.length).toBeGreaterThan(0);
    expect(q.header.length).toBeLessThanOrEqual(12);
    expect(q.options.length).toBeGreaterThanOrEqual(2);
    expect(q.options.length).toBeLessThanOrEqual(4);
    for (const o of q.options) {
      expect(Object.keys(o).sort()).toEqual(["description", "label"]);
      expect(o.label.length).toBeGreaterThan(0);
      expect(o.label).toBe(o.label.trim());
      expect(o.description).toBe(o.description.trim());
    }
  }
}

async function readToolCall(resp: Response, protocol: "openai" | "anthropic", stream: boolean) {
  const raw = await resp.text();
  if (protocol === "openai") {
    if (!stream) {
      const tc = JSON.parse(raw).choices[0].message.tool_calls[0];
      return { id: tc.id, name: tc.function.name, args: JSON.parse(tc.function.arguments) };
    }
    let id = "", name = "", buf = "";
    for (const l of raw.split("\n")) {
      if (!l.startsWith("data:") || l.includes("[DONE]")) continue;
      const tc = JSON.parse(l.slice(5)).choices?.[0]?.delta?.tool_calls?.[0];
      if (tc?.id) id = tc.id;
      if (tc?.function?.name) name = tc.function.name;
      if (tc?.function?.arguments) buf += tc.function.arguments;
    }
    return { id, name, args: JSON.parse(buf) };
  }
  if (!stream) {
    const b = JSON.parse(raw).content[0];
    return { id: b.id, name: b.name, args: b.input };
  }
  let id = "", name = "", buf = "";
  for (const l of raw.split("\n")) {
    if (!l.startsWith("data:")) continue;
    const e = JSON.parse(l.slice(5));
    if (e.type === "content_block_start") { id = e.content_block.id; name = e.content_block.name; }
    if (e.type === "content_block_delta") buf += e.delta.partial_json;
  }
  return { id, name, args: JSON.parse(buf) };
}

describe("CodeBuddy 5.1.0 AskUserQuestion compatibility", () => {
  const config = { enabled: true, maxRetries: 3 } as SessionInitConfig;

  it("detects AskUserQuestion on both OpenAI and Anthropic tools and falls back on legacy", () => {
    expect(detectClientCapabilities("codebuddy", { tools: CB_510_OPENAI_TOOLS }).codeBuddyAskTool).toBe("ask_user_question");
    expect(detectClientCapabilities("codebuddy", { tools: CB_510_ANTHROPIC_TOOLS }).codeBuddyAskTool).toBe("ask_user_question");
    expect(detectClientCapabilities("codebuddy", { tools: CB_LEGACY_TOOLS }).codeBuddyAskTool).toBe("ask_followup_question");
    expect(detectClientCapabilities("codebuddy", {}).codeBuddyAskTool).toBe("ask_followup_question");
    expect(detectClientCapabilities("workbuddy", { tools: [] }).askUserQuestion).toBe(false);
  });

  it("emits valid 5.1.0 AskUserQuestion payloads across OpenAI/Anthropic stream & non-stream", async () => {
    const teams = makeTeams(5, 5, 5);
    for (const protocol of ["openai", "anthropic"] as const) {
      for (const stream of [false, true]) {
        for (const stage of ["asset_confirm", "team", "agent_select", "task_select"] as const) {
          const resp = buildFormResponse({ teams, stage, selectedTeamId: teams[0].team_id, protocol, stream, askToolMode: "ask_user_question" });
          const tc = await readToolCall(resp, protocol, stream);
          expect(tc.name).toBe("AskUserQuestion");
          assertValid510Payload(tc.args);
        }
      }
    }
  });

  it("parses 5.1.0 bullet Q&A receipts (→, ->, MORE, skip/decline) and Anthropic toolu_session_init_", () => {
    const teams = makeTeams(2, 2, 2);
    const hint = "（请选择最匹配的选项，当前暂不支持自定义输入。若选择跳过，本次 Session 将不注入团队资产）";
    expect(extractAssetConfirm(` · 本次对话是否要关联团队资产？${hint} → ${ASSET_CONFIRM_YES}`)).toBe(true);
    expect(extractAssetConfirm(` · 本次对话是否要关联团队资产？${hint} -> ${ASSET_CONFIRM_NO}`)).toBe(false);
    expect(extractBulletQaAnswer(` · 请选择 Team（第 1/2 页）：${hint} → ${MORE_LABEL}`)).toBe(MORE_LABEL);

    const skipped = 'The user chose not to answer these questions.\nQuestions skipped:\n- "请选择「Team 1」下要使用的 Agent"';
    expect(extractAssetConfirm(skipped)).toBe(false);
    expect(extractTeamFromOptionText(skipped, teams)).toBe(BYPASS_MARKER);
    expect(extractAgentOnly(skipped, teams, teams[0].team_id)).toBe(BYPASS_MARKER);
    expect(extractTaskOnly(skipped, teams, teams[0].team_id)).toBe(BYPASS_MARKER);

    const anthText = getLastUserMessageText([
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "toolu_session_init_1", content: ` · Q${hint} → ${ASSET_CONFIRM_NO}` },
          { type: "text", text: `<system-reminder>${ASSET_CONFIRM_YES}</system-reminder>` },
        ],
      },
    ]);
    expect(extractAssetConfirm(anthText)).toBe(false);
  });

  it("runs full paginated 5.1.0 flow on OpenAI and Anthropic", async () => {
    for (const protocol of ["openai", "anthropic"] as const) {
      const teams = makeTeams(5, 5, 5);
      const store = new SessionStore();
      const meta = makeMeta(teams);
      const tools = protocol === "openai" ? CB_510_OPENAI_TOOLS : CB_510_ANTHROPIC_TOOLS;
      const reqCtx = { stream: protocol === "anthropic", modelId: "m1", protocol, capabilities: detectClientCapabilities("codebuddy", { tools }) };
      const sid = `sess-510-${protocol}`;

      const answers = [ASSET_CONFIRM_YES, MORE_LABEL, "Team 4 (00000004)", MORE_LABEL, "Agent 4-5 (40000005)", MORE_LABEL, "Task 4-5 (40000005)"];
      let res = await handleSessionInit(sid, "u1", [{ role: "user", content: "hi" }], config, store, reqCtx, "codebuddy", meta, "sk", "sp");
      for (const ans of answers) {
        expect(res.intercepted).toBe(true);
        const tc = await readToolCall(res.response!, protocol, reqCtx.stream);
        expect(tc.name).toBe("AskUserQuestion");
        assertValid510Payload(tc.args);
        // Verified from CodeBuddy CN 5.1.0 `@tencent-ai/agent-harness` (cli/dist-server/6256.cjs):
        // AskUserQuestion.execute() formats answers as ` · ${question} ${arrowRight} ${answer}`.
        const receipt = ` · ${tc.args.questions[0].question} → ${ans}`;
        const replyMsg = protocol === "openai"
          ? { role: "tool", tool_call_id: tc.id, content: receipt }
          : { role: "user", content: [{ type: "tool_result", tool_use_id: tc.id, content: receipt }] };
        res = await handleSessionInit(sid, "u1", [{ role: "user", content: "hi" }, replyMsg], config, store, reqCtx, "codebuddy", meta, "sk", "sp");
      }
      expect(res.intercepted).toBe(false);
      expect(res.sessionInfo).toMatchObject({ team_id: "team-00000004", agent_id: "agt-40000005", task_id: "tsk-40000005" });
    }
  });

  it("keeps legacy CodeBuddy ask_followup_question one-shot flow intact", async () => {
    const teams = makeTeams(5, 5, 5);
    const store = new SessionStore();
    const meta = makeMeta(teams);
    const reqCtx = { stream: false, modelId: "m1", protocol: "openai" as const, questionsAsArray: true, capabilities: detectClientCapabilities("codebuddy", { tools: CB_LEGACY_TOOLS }) };
    const cfg = { enabled: true, maxRetries: 3, skipAssetConfirm: true } as SessionInitConfig;

    const r1 = await handleSessionInit("sess-old", "u1", [{ role: "user", content: "hi" }], cfg, store, reqCtx, "codebuddy", meta, "sk", "sp");
    const tc1 = await readToolCall(r1.response!, "openai", false);
    expect(tc1.name).toBe("ask_followup_question");
    expect(tc1.args.questions[0].options).toHaveLength(5);

    const r2 = await handleSessionInit("sess-old", "u1", [{ role: "user", content: '<question_answer><question_item id="team"><answers>Team 5 (00000005)</answers></question_item></question_answer>' }], cfg, store, reqCtx, "codebuddy", meta, "sk", "sp");
    const tc2 = await readToolCall(r2.response!, "openai", false);
    expect(tc2.name).toBe("ask_followup_question");
    expect(tc2.args.questions.map((q: any) => q.id)).toEqual(["agent", "task"]);

    const r3 = await handleSessionInit("sess-old", "u1", [{ role: "user", content: '<question_answer><question_item id="agent"><answers>Agent 5-4 (50000004)</answers></question_item><question_item id="task"><answers>Task 5-3 (50000003)</answers></question_item></question_answer>' }], cfg, store, reqCtx, "codebuddy", meta, "sk", "sp");
    expect(r3.intercepted).toBe(false);
    expect(r3.sessionInfo).toMatchObject({ team_id: "team-00000005", agent_id: "agt-50000004", task_id: "tsk-50000003" });
  });

  it("P1: auto-selects solo agent when preset x-team-id resolves to a 1-agent team (OpenAI & Anthropic)", async () => {
    const teams: TeamOption[] = [
      {
        team_id: "team-solo0001",
        team_name: "Solo Team",
        agents: [{ agent_id: "agt-solo0001", agent_name: "Only Agent" }],
        tasks: [
          { task_id: "tsk-solo0001", task_name: "Task 1" },
          { task_id: "tsk-solo0002", task_name: "Task 2" },
        ],
      },
      {
        team_id: "team-solo0002",
        team_name: "Solo One-Task Team",
        agents: [{ agent_id: "agt-solo0002", agent_name: "Only Agent 2" }],
        tasks: [{ task_id: "tsk-solo0003", task_name: "Only Task" }],
      },
    ];
    const presetCfg = {
      enabled: true,
      maxRetries: 3,
      headerAutoSelect: { enabled: true },
    } as SessionInitConfig;

    for (const protocol of ["openai", "anthropic"] as const) {
      const tools = protocol === "openai" ? CB_510_OPENAI_TOOLS : CB_510_ANTHROPIC_TOOLS;
      const reqCtx = {
        stream: false,
        modelId: "m1",
        protocol,
        capabilities: detectClientCapabilities("codebuddy", { tools }),
      };

      // Case A: preset team has 1 agent + 2 tasks → auto-select agent, jump straight to valid task_select form
      const resA = await handleSessionInit(
        `sess-preset-2t-${protocol}`, "u1", [{ role: "user", content: "hi" }],
        presetCfg, new SessionStore(), reqCtx, "codebuddy", makeMeta(teams), "sk", "sp",
        { teamId: "team-solo0001" },
      );
      expect(resA.intercepted).toBe(true);
      const tcA = await readToolCall(resA.response!, protocol, false);
      expect(tcA.name).toBe("AskUserQuestion");
      expect(tcA.args.questions[0].header).toBe("Task");
      assertValid510Payload(tcA.args);

      // Case B: preset team has 1 agent + 1 task → completeRegistration directly
      const resB = await handleSessionInit(
        `sess-preset-1t-${protocol}`, "u1", [{ role: "user", content: "hi" }],
        presetCfg, new SessionStore(), reqCtx, "codebuddy", makeMeta(teams), "sk", "sp",
        { teamId: "team-solo0002" },
      );
      expect(resB.intercepted).toBe(false);
      expect(resB.sessionInfo).toMatchObject({
        team_id: "team-solo0002",
        agent_id: "agt-solo0002",
        task_id: "tsk-solo0003",
      });
    }
  });

  it("P1: legacy multi_question_result JSON respects result.answers (no false YES on NO or empty answers)", () => {
    const noPayload = JSON.stringify({
      status: "success",
      success: true,
      result: {
        type: "multi_question_result",
        questions: [{ id: "asset_confirm", options: [ASSET_CONFIRM_YES, ASSET_CONFIRM_NO], multiSelect: false }],
        answers: { asset_confirm: ASSET_CONFIRM_NO },
      },
    });
    expect(extractAssetConfirm(noPayload)).toBe(false);

    const emptyPayload = JSON.stringify({
      status: "success",
      success: true,
      result: {
        type: "multi_question_result",
        questions: [{ id: "asset_confirm", options: [ASSET_CONFIRM_YES, ASSET_CONFIRM_NO], multiSelect: false }],
        answers: {},
      },
    });
    expect(extractAssetConfirm(emptyPayload)).toBeNull();

    const yesPayload = JSON.stringify({
      status: "success",
      success: true,
      result: {
        type: "multi_question_result",
        questions: [{ id: "asset_confirm", options: [ASSET_CONFIRM_YES, ASSET_CONFIRM_NO], multiSelect: false }],
        answers: { asset_confirm: ASSET_CONFIRM_YES },
      },
    });
    expect(extractAssetConfirm(yesPayload)).toBe(true);

    // Non-asset_confirm multi_question_result JSON must not leak team answer into asset_confirm
    const teamOnlyMqr = JSON.stringify({
      result: { type: "multi_question_result", answers: { team: "是，测试团队" } },
    });
    expect(extractAssetConfirm(teamOnlyMqr)).toBeNull();

    // q1/q2-keyed JSON envelope works consistently in extractTaskOnly
    const q1q2Mqr = JSON.stringify({
      result: { type: "multi_question_result", answers: { q1: "Agent 1-1 (10000001)", q2: "Task 1-2 (10000002)" } },
    });
    expect(extractTaskOnly(q1q2Mqr, makeTeams(1, 2, 2), "team-00000001")).toBe("tsk-10000002");
  });

  it("P1: legacy multi_question_result JSON partial/invalid/empty answers never fallback-match options or question text", async () => {
    const teams = makeTeams(1, 2, 2);
    const makeMqr = (answers: Record<string, string>) =>
      JSON.stringify({
        status: "success",
        success: true,
        result: {
          type: "multi_question_result",
          questions: [
            {
              id: "agent",
              question: "请选择「Team 1」下要使用的 Agent：（请选择最匹配的选项）",
              options: ["Agent 1-1 (10000001)", "Agent 1-2 (10000002)"],
              multiSelect: false,
            },
            {
              id: "task",
              question: "请选择「Team 1」下关联的任务：（请选择最匹配的选项）",
              options: ["Task 1-1 (10000001)", "Task 1-2 (10000002)"],
              multiSelect: false,
            },
          ],
          answers,
        },
      });

    // 1. Both answered → exact binding
    expect(
      extractFromOptionText(
        makeMqr({ agent: "Agent 1-2 (10000002)", task: "Task 1-2 (10000002)" }),
        teams,
        "team-00000001",
      ),
    ).toEqual({ agent_id: "agt-10000002", task_id: "tsk-10000002" });

    // 2. Only Agent answered → task_id stays undefined (never auto-binds Task from options)
    expect(
      extractFromOptionText(makeMqr({ agent: "Agent 1-2 (10000002)" }), teams, "team-00000001"),
    ).toEqual({ agent_id: "agt-10000002", task_id: undefined });

    // 3. Only Task answered → null (never auto-binds Agent from options)
    expect(
      extractFromOptionText(makeMqr({ task: "Task 1-2 (10000002)" }), teams, "team-00000001"),
    ).toBeNull();

    // 4. Invalid Agent (including substring collision & bad suffix) → null (strict JSON match)
    const namedTeams: TeamOption[] = [
      {
        team_id: "team-00000001",
        team_name: "Team 1",
        agents: [
          { agent_id: "agt-10000001", agent_name: "Alpha" },
          { agent_id: "agt-10000002", agent_name: "Beta" },
        ],
        tasks: [{ task_id: "tsk-10000001", task_name: "Task 1-1" }],
      },
    ];
    expect(extractFromOptionText(makeMqr({ agent: "nonexistent-agent" }), teams, "team-00000001")).toBeNull();
    expect(extractFromOptionText(makeMqr({ agent: "NotAlpha" }), namedTeams, "team-00000001")).toBeNull();
    expect(extractFromOptionText(makeMqr({ agent: "Beta (99999999)" }), namedTeams, "team-00000001")).toBeNull();

    // 5. Both empty → extractFromOptionText & extractStructured both return null (retries instead of bypass)
    const emptyMqr = makeMqr({});
    expect(extractFromOptionText(emptyMqr, teams, "team-00000001")).toBeNull();
    expect(extractStructured(emptyMqr)).toBeNull();

    const store = new SessionStore();
    const meta = makeMeta(teams);
    const legacyCtx = {
      stream: false,
      modelId: "m1",
      protocol: "openai" as const,
      questionsAsArray: true,
      capabilities: detectClientCapabilities("codebuddy", { tools: CB_LEGACY_TOOLS }),
    };
    const cfg = { enabled: true, maxRetries: 3, skipAssetConfirm: true } as SessionInitConfig;
    const r1 = await handleSessionInit("sess-mqr-empty", "u1", [{ role: "user", content: "hi" }], cfg, store, legacyCtx, "codebuddy", meta, "sk", "sp");
    const tc1 = await readToolCall(r1.response!, "openai", false);
    const r2 = await handleSessionInit(
      "sess-mqr-empty",
      "u1",
      [{ role: "user", content: "hi" }, { role: "tool", tool_call_id: tc1.id, content: emptyMqr }],
      cfg,
      store,
      legacyCtx,
      "codebuddy",
      meta,
      "sk",
      "sp",
    );
    expect(r2.intercepted).toBe(true);
    expect(r2.bypassed).toBeFalsy();
  });

  it("P2: wecom-identity-form uses AskUserQuestion on OpenAI for 5.1.0 and parses bullet Q&A receipt", async () => {
    const wecomCfg = { wecomIdentity: { enabled: true, maxNameLength: 64 } } as ProxyConfig;
    const rNew = await requireWecomIdentity(
      wecomCfg,
      "sk-new",
      { stream: false, tools: CB_510_OPENAI_TOOLS, messages: [{ role: "user", content: "hi" }] },
      "openai",
    );
    expect(rNew.kind).toBe("intercept");
    if (rNew.kind === "intercept") {
      const tc = await readToolCall(rNew.response, "openai", false);
      expect(tc.name).toBe("AskUserQuestion");
      assertValid510Payload(tc.args);
    }

    const rAns = await requireWecomIdentity(
      wecomCfg,
      "sk-ans",
      {
        stream: false,
        tools: CB_510_OPENAI_TOOLS,
        messages: [{ role: "tool", tool_call_id: WECOM_NAME_CALL_ID, content: " · 请填写自己的企业微信名称（必填）。 → alice" }],
      },
      "openai",
    );
    expect(rAns).toEqual({ kind: "resolved", name: "alice" });

    // Declined receipt must be rejected (428), never saved as a wecom name
    const rDeclined = await requireWecomIdentity(
      wecomCfg,
      "sk-declined",
      {
        stream: false,
        tools: CB_510_OPENAI_TOOLS,
        messages: [{ role: "tool", tool_call_id: WECOM_NAME_CALL_ID, content: "User declined to answer questions" }],
      },
      "openai",
    );
    expect(rDeclined.kind).toBe("rejected");

    // Empty tool result on a follow-up request that omits tools keeps AskUserQuestion from history
    const rReissue = await requireWecomIdentity(
      wecomCfg,
      "sk-reissue",
      {
        stream: false,
        messages: [
          { role: "user", content: "hi" },
          {
            role: "assistant",
            content: null,
            tool_calls: [{ id: WECOM_NAME_CALL_ID, type: "function", function: { name: "AskUserQuestion", arguments: "{}" } }],
          },
          { role: "tool", tool_call_id: WECOM_NAME_CALL_ID, content: "" },
        ],
      },
      "openai",
    );
    expect(rReissue.kind).toBe("intercept");
    if (rReissue.kind === "intercept") {
      const tc = await readToolCall(rReissue.response, "openai", false);
      expect(tc.name).toBe("AskUserQuestion");
    }
  });

  it("P3: real option whose name contains MORE_LABEL (`更多 →`) selects the option instead of paginating", async () => {
    const teams = makeTeams(5, 2, 2);
    teams[0].team_name = `保留${MORE_LABEL}团队`;
    const store = new SessionStore();
    const meta = makeMeta(teams);
    const reqCtx = {
      stream: false,
      modelId: "m1",
      protocol: "openai" as const,
      capabilities: detectClientCapabilities("codebuddy", { tools: CB_510_OPENAI_TOOLS }),
    };
    const cfg = { enabled: true, maxRetries: 3, skipAssetConfirm: true } as SessionInitConfig;
    const r1 = await handleSessionInit("sess-more-name", "u1", [{ role: "user", content: "hi" }], cfg, store, reqCtx, "codebuddy", meta, "sk", "sp");
    const tc1 = await readToolCall(r1.response!, "openai", false);
    const r2 = await handleSessionInit(
      "sess-more-name",
      "u1",
      [
        { role: "user", content: "hi" },
        { role: "tool", tool_call_id: tc1.id, content: ` · ${tc1.args.questions[0].question} → 保留${MORE_LABEL}团队 (00000001)` },
      ],
      cfg,
      store,
      reqCtx,
      "codebuddy",
      meta,
      "sk",
      "sp",
    );
    expect(r2.intercepted).toBe(true);
    const tc2 = await readToolCall(r2.response!, "openai", false);
    expect(tc2.args.questions[0].header).toBe("Agent");
  });
});
