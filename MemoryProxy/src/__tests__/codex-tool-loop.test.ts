/**
 * Issue #1245 regression suite — Codex /v1/responses tool-loop L0 archiving.
 *
 * Orthogonal coverage:
 * 1. `isToolLoopContinuation(input)` — positional matrix across all Responses
 *    API tool-output types, Proxy-synthesized tool outputs (`session-init`,
 *    `client_tool` skill load, and `wecom-identity` form), multi-turn history
 *    replay, and malformed inputs.
 * 2. `stageArchive` (`sync-await` + `allowAssistantOnlyTdai` default=false guard)
 *    and unchanged `recordTdaiTurn` guard (must ignore null `userMessage` even
 *    with non-empty assistant content so direct callers in anthropic/openai-chat
 *    remain unaffected).
 * 3. End-to-end 5-round Codex SSE stream pipeline: `buildArchiveCtx` ->
 *    `consumeCodexStream` -> `triggerCodexArchiveHooks` -> `stageArchive` ->
 *    `TdaiClient.addConversation` (`/v3/conversation/add`).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildArchiveCtx,
  consumeCodexStream,
  isToolLoopContinuation,
} from "../pipeline/runners/codex.js";
import { stageArchive } from "../pipeline/stages/archive.js";
import { recordTdaiTurn } from "../tdai/recorder.js";
import { flushPendingWrites } from "../tdai/pending-writes.js";
import type { TdaiClient } from "../tdai/client.js";
import { TOOLCALL_PREFIX as CODEX_SESSION_INIT_PREFIX } from "../session/codex/form.js";
import { SKILL_LOAD_TOOL_PREFIX } from "../skill/selection/delivery/detect.js";
import { WECOM_NAME_CALL_ID } from "../wecom-identity-form.js";
import type { ProxyConfig } from "../types.js";
import type { TdaiIdentity, TdaiMessage } from "../tdai/types.js";

const user = (text: string) => ({ type: "message", role: "user", content: [{ type: "input_text", text }] });
const assistant = (text: string) => ({ type: "message", role: "assistant", content: [{ type: "output_text", text }] });
const fc = (id: string, name = "shell") => ({ type: "function_call", call_id: id, name, arguments: "{}" });
const fco = (id: string, output = "ok") => ({ type: "function_call_output", call_id: id, output });
const customCall = (id: string) => ({ type: "custom_tool_call", call_id: id, name: "apply_patch", input: "***" });
const customOut = (id: string) => ({ type: "custom_tool_call_output", call_id: id, output: "patched" });

const TEST_SESSION_INFO: Record<string, unknown> = {
  team_id: "team-1",
  user_id: "user-1",
  agent_id: "agent-1",
  session_id: "sess-codex-1245",
  space_id: "space-test",
};

const TEST_IDENTITY: TdaiIdentity = {
  teamId: "team-1",
  userId: "user-1",
  agentId: "agent-1",
  sessionId: "sess-codex-1245",
};

function makeTestConfig(): ProxyConfig {
  return {
    tdai: {
      enabled: true,
      endpoint: "http://tdai.local",
      apiKey: "test-key",
      serviceId: "space-test",
      memory: {
        enabled: true,
        writeL0: true,
        recallL1: false,
        injectL2L3: false,
        l1Limit: 5,
        l2Limit: 5,
        timeoutMs: 5000,
      },
    },
    extraction: { enabled: true, extractors: ["tdai-memory"] },
    clickhouse: { enabled: false },
    opik: { enabled: false },
    rateLimit: { enabled: false },
    creditReport: { enabled: false },
    log: { enabled: false, file: "" },
  } as unknown as ProxyConfig;
}

function makeSseStream(events: Array<Record<string, unknown>>): ReadableStream<Uint8Array> {
  const payload = events.map((evt) => `data: ${JSON.stringify(evt)}\n\n`).join("");
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(payload));
      controller.close();
    },
  });
}

async function runCodexStreamRound(params: {
  config: ProxyConfig;
  input: unknown[];
  assistantText: string;
  toolCalls?: number;
}): Promise<void> {
  const archiveCtx = buildArchiveCtx({
    config: params.config,
    sessionInfo: TEST_SESSION_INFO,
    injectionSkipped: false,
    input: params.input,
    sessionKey: "sess-codex-1245",
    agentSource: "codex",
    spaceId: "space-test",
    userId: "user-1",
    callerUserKey: "sk-user-1",
  });

  const events: Array<Record<string, unknown>> = [];
  if (params.assistantText) {
    events.push({ type: "response.output_text.delta", delta: params.assistantText });
  }
  for (let i = 0; i < (params.toolCalls ?? 0); i++) {
    events.push({ type: "response.output_item.added", item: { type: "function_call", call_id: `fc_${i}`, name: "shell" } });
  }
  events.push({ type: "response.completed", response: { status: "completed", output: [] } });

  let resolveDone!: () => void;
  const donePromise = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  consumeCodexStream(makeSseStream(events), {
    lf: null,
    modelId: "gpt-5-codex",
    startTime: new Date().toISOString(),
    upstreamUrl: "http://upstream.local/v1/responses",
    inputBody: { input: params.input },
    pipe: {
      ids: () => ({ traceId: "trace-1", requestId: "req-1" }),
      info: vi.fn(),
      error: vi.fn(),
      streamDone: vi.fn(() => resolveDone()),
    } as unknown as Parameters<typeof consumeCodexStream>[1]["pipe"],
    config: params.config,
    skipCreditReport: true,
    archiveCtx,
  });

  await donePromise;
  await flushPendingWrites(5000);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("isToolLoopContinuation", () => {
  const initId = `${CODEX_SESSION_INIT_PREFIX}team_1`;
  const skillId = `${SKILL_LOAD_TOOL_PREFIX}deploy_v2`;

  it.each<[string, unknown, boolean]>([
    ["first round (user only)", [user("hi")], false],
    ["single function_call_output", [user("hi"), fc("c1"), fco("c1")], true],
    ["multi-round tool loop", [user("hi"), fc("c1"), fco("c1"), fc("c2"), fco("c2")], true],
    ["custom_tool_call_output (apply_patch)", [user("edit"), customCall("p1"), customOut("p1")], true],
    ["local_shell_call_output", [user("run"), { type: "local_shell_call_output", call_id: "s1", output: "0" }], true],
    ["computer_call_output", [user("click"), { type: "computer_call_output", call_id: "k1", output: "ok" }], true],
    ["new user turn after finished tool loop (full history re-sent)", [user("t1"), fc("c1"), fco("c1"), assistant("done"), user("t2")], false],
    ["second tool loop on later turn", [user("t1"), fc("c1"), fco("c1"), assistant("done"), user("t2"), fc("c2"), fco("c2")], true],
    ["Proxy session-init form output ignored (first real upstream round)", [user("t1"), fc(initId, "request_user_input"), fco(initId, "Team A")], false],
    ["real tool output after session-init IS continuation", [user("t1"), fc(initId, "request_user_input"), fco(initId, "Team A"), fc("c1"), fco("c1")], true],
    ["Proxy client_tool skill load output ignored", [user("t1"), fc("c0"), fco("c0"), assistant("done"), user("t2"), fc(skillId), fco(skillId)], false],
    ["real tool output after skill load IS continuation", [user("t2"), fc(skillId), fco(skillId), fc("c2"), fco("c2")], true],
    ["Proxy wecom-identity form output ignored", [user("t1"), fc(WECOM_NAME_CALL_ID, "tdai_set_wecom_name"), fco(WECOM_NAME_CALL_ID, "alice")], false],
    ["real tool output after wecom-identity form IS continuation", [user("t1"), fc(WECOM_NAME_CALL_ID, "tdai_set_wecom_name"), fco(WECOM_NAME_CALL_ID, "alice"), fc("c1"), fco("c1")], true],
    ["non-array / empty / unknown items", undefined, false],
    ["string input", "not-an-array", false],
    ["empty array", [], false],
    ["unrecognized items after user", [user("hi"), { foo: "bar" }, null], false],
  ])("%s -> %s", (_label, input, expected) => {
    expect(isToolLoopContinuation(input)).toBe(expected);
  });
});

describe("stageArchive & recordTdaiTurn guard contracts", () => {
  it("keeps conservative default (allowAssistantOnlyTdai=false) for other callers and supports opt-in sync-await assistant-only writes", async () => {
    const addConversation = vi.fn(async () => {});
    const mockClient = { addConversation } as unknown as TdaiClient;
    const config = makeTestConfig();
    const baseStage = {
      config,
      sessionKey: "sess-1",
      sessionInfo: TEST_SESSION_INFO,
      inputMessages: [],
      protocol: "responses" as const,
      tdaiClient: mockClient,
      tdaiIdentity: TEST_IDENTITY,
      tdaiUserMessage: undefined,
      isAuxiliary: false,
      dshHeadless: false,
      tdaiWriteMode: "sync-await" as const,
    };

    // Default (e.g. workbuddy): skips L0 when tdaiUserMessage is absent, writes normally when present.
    await stageArchive({ ...baseStage, agentSource: "workbuddy", assistant: { text: "reply", raw: null } });
    expect(addConversation).not.toHaveBeenCalled();

    const userMsg: TdaiMessage = { role: "user", content: "hello" };
    await stageArchive({ ...baseStage, agentSource: "workbuddy", tdaiUserMessage: userMsg, assistant: { text: "reply", raw: null } });
    expect(addConversation).toHaveBeenCalledTimes(1);
    expect(addConversation).toHaveBeenCalledWith(TEST_IDENTITY, [userMsg, { role: "assistant", content: "reply" }]);

    // Opt-in sync-await: writes assistant-only increment when text is non-empty, skips whitespace-only.
    addConversation.mockClear();
    await stageArchive({ ...baseStage, agentSource: "codex", allowAssistantOnlyTdai: true, assistant: { text: "reply", raw: null } });
    expect(addConversation).toHaveBeenCalledTimes(1);
    expect(addConversation).toHaveBeenCalledWith(TEST_IDENTITY, [{ role: "assistant", content: "reply" }]);

    addConversation.mockClear();
    await stageArchive({ ...baseStage, agentSource: "codex", allowAssistantOnlyTdai: true, assistant: { text: "  ", raw: null } });
    // Direct recordTdaiTurn callers (e.g. anthropic.ts / openai-chat.ts) keep strict userMessage guard.
    await recordTdaiTurn(mockClient, null, { role: "user", content: "hi" }, "ok");
    await recordTdaiTurn(mockClient, TEST_IDENTITY, null, "non-empty assistant reply");
    await recordTdaiTurn(mockClient, TEST_IDENTITY, null, "  ");
    expect(addConversation).not.toHaveBeenCalled();
  });
});

describe("Codex multi-round tool loop L0 archive end-to-end (issue #1245)", () => {
  it("writes each user prompt strictly ONCE across a 5-round tool loop while preserving assistant increments", async () => {
    const writtenBatches: TdaiMessage[][] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      expect(String(url)).toBe("http://tdai.local/v3/conversation/add");
      const body = JSON.parse(String(init?.body ?? "{}")) as { messages: TdaiMessage[] };
      writtenBatches.push(body.messages);
      return new Response(JSON.stringify({ code: 0, data: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const config = makeTestConfig();
    const initCallId = `${CODEX_SESSION_INIT_PREFIX}agent_1`;
    const skillCallId = `${SKILL_LOAD_TOOL_PREFIX}lint_v1`;

    const r0 = [
      user("Investigate flaky timeout in payment worker"),
      fc(WECOM_NAME_CALL_ID, "tdai_set_wecom_name"),
      fco(WECOM_NAME_CALL_ID, "alice"),
      fc(initCallId, "request_user_input"),
      fco(initCallId, "Team Core"),
    ];
    const r1 = [...r0, fc("call_read_1"), fco("call_read_1", "worker.ts...")];
    const r2 = [...r1, fc("call_grep_2"), fco("call_grep_2", "timeout=5000")];
    const r3 = [...r2, customCall("call_patch_3"), customOut("call_patch_3")];
    const r4 = [...r3, assistant("Increased timeout to 30s."), user("Now run the linter"), fc(skillCallId), fco(skillCallId, "<loaded_skill/>")];

    // Turn 1: R0 (post session-init) -> R1 (empty tool round) -> R2 (intermediate text) -> R3 (apply_patch final)
    await runCodexStreamRound({ config, input: r0, assistantText: "", toolCalls: 1 });
    await runCodexStreamRound({ config, input: r1, assistantText: "", toolCalls: 1 });
    await runCodexStreamRound({ config, input: r2, assistantText: "Found 5s timeout, patching.", toolCalls: 1 });
    await runCodexStreamRound({ config, input: r3, assistantText: "Increased timeout to 30s.", toolCalls: 0 });
    // Turn 2: R0 (new user turn after full history replay + Proxy skill load)
    await runCodexStreamRound({ config, input: r4, assistantText: "Linter passed with 0 warnings.", toolCalls: 0 });

    expect(writtenBatches).toEqual([
      [{ role: "user", content: "Investigate flaky timeout in payment worker" }],
      [{ role: "assistant", content: "Found 5s timeout, patching." }],
      [{ role: "assistant", content: "Increased timeout to 30s." }],
      [
        { role: "user", content: "Now run the linter" },
        { role: "assistant", content: "Linter passed with 0 warnings." },
      ],
    ]);
  });
});
